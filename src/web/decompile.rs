//! 未验证合约的服务端反编译（启发式）。
//!
//! 思路（与 scan 站点同类）：
//!   1. evmole 给出函数表（selector / 入口偏移 / 参数类型 / 可变性）、存储布局、
//!      控制流图（基本块 + 静态/动态跳转目标）和 CBOR metadata；
//!   2. 对每个基本块做栈式符号执行：常量折叠、CALLDATALOAD/SLOAD/MLOAD 等
//!      构造表达式，SSTORE/LOG/CALL/RETURN/REVERT 生成语句；
//!   3. 沿 CFG 把基本块结构化输出为 Solidity 伪代码（if/else、循环回边退化为
//!      注释/continue、不可达分支截断），并给出存储变量声明。
//!
//! 输出仅用于阅读参考，不保证 100% 准确（与站点声明一致）。

use std::collections::{BTreeMap, HashMap, HashSet};

use alloy_primitives::U256;
use evmole::control_flow_graph::{Block, BlockType, ControlFlowGraph};
use evmole::{contract_info, ContractInfoArgs, Function as EvmFunction};

const MAX_BLOCKS_PER_FN: usize = 120;
const MAX_DEPTH: usize = 6;
const MAX_STATS_LINES: usize = 8000;

#[derive(Debug, Clone)]
enum Val {
    Const(U256),
    Arg(usize),
    Sym(String),
}

impl Val {
    fn sol(&self) -> String {
        match self {
            Val::Const(v) => fmt_num(*v),
            Val::Arg(i) => format!("arg{i}"),
            Val::Sym(s) => s.clone(),
        }
    }

    fn as_const(&self) -> Option<U256> {
        match self {
            Val::Const(v) => Some(*v),
            _ => None,
        }
    }

    fn is_zero(&self) -> bool {
        matches!(self, Val::Const(v) if v.is_zero())
    }
}

fn fmt_num(v: U256) -> String {
    if v.is_zero() {
        return "0".into();
    }
    if v < U256::from(1_000_000u64) {
        return v.to_string();
    }
    let hex = format!("{v:x}");
    let trimmed = hex.trim_start_matches('0');
    if trimmed.len() <= 16 {
        format!("0x{trimmed}")
    } else {
        format!("0x{}…{}", &trimmed[..8], &trimmed[trimmed.len() - 6..])
    }
}

fn fmt_hex_full(v: U256) -> String {
    format!("0x{v:064x}")
}

fn bin(op: &str, a: Val, b: Val) -> Val {
    // 常量折叠
    if let (Val::Const(x), Val::Const(y)) = (&a, &b) {
        let (x, y) = (*x, *y);
        let folded = match op {
            "+" => Some(x.wrapping_add(y)),
            "-" => Some(x.wrapping_sub(y)),
            "*" => Some(x.wrapping_mul(y)),
            "/" => Some(if y.is_zero() { U256::ZERO } else { x / y }),
            "%" => Some(if y.is_zero() { U256::ZERO } else { x % y }),
            "**" => Some(x.wrapping_pow(y)),
            "&" => Some(x & y),
            "|" => Some(x | y),
            "^" => Some(x ^ y),
            "==" => Some(if x == y { U256::from(1) } else { U256::ZERO }),
            "!=" => Some(if x != y { U256::from(1) } else { U256::ZERO }),
            "<" => Some(if x < y { U256::from(1) } else { U256::ZERO }),
            ">" => Some(if x > y { U256::from(1) } else { U256::ZERO }),
            "<<" => Some(shift_left(x, y)),
            ">>" => Some(shift_right(x, y)),
            _ => None,
        };
        if let Some(v) = folded {
            return Val::Const(v);
        }
    }
    // 常见恒等式
    match op {
        "+" => {
            if a.is_zero() {
                return b;
            }
            if b.is_zero() {
                return a;
            }
        }
        "-" => {
            if b.is_zero() {
                return a;
            }
        }
        "*" => {
            if a.is_zero() || b.is_zero() {
                return Val::Const(U256::ZERO);
            }
            if a.as_const() == Some(U256::from(1)) {
                return b;
            }
            if b.as_const() == Some(U256::from(1)) {
                return a;
            }
        }
        "&" => {
            if let (Some(x), Val::Const(y)) = (a.as_const(), &b) {
                if (*y == U256::from(u32::MAX)) && x <= U256::from(u32::MAX) {
                    return a;
                }
            }
            if let (Val::Const(x), Some(y)) = (&a, b.as_const()) {
                if x == &y {
                    return a;
                }
            }
        }
        "|" | "^" => {
            if a.is_zero() {
                return b;
            }
            if b.is_zero() {
                return a;
            }
        }
        "<<" | ">>" => {
            if b.as_const().map(|v| v.is_zero()).unwrap_or(false) {
                return a;
            }
        }
        _ => {}
    }
    cap_expr(format!("({} {} {})", paren(&a), op, paren(&b)))
}

fn paren(v: &Val) -> String {
    match v {
        Val::Const(_) | Val::Arg(_) => v.sol(),
        Val::Sym(s) if !s.starts_with('(') && !s.contains(' ') => s.clone(),
        Val::Sym(s) => format!("({s})"),
    }
}

fn shift_left(x: U256, s: U256) -> U256 {
    if s >= U256::from(256u64) {
        return U256::ZERO;
    }
    let n = s.to::<u64>() as usize;
    x << n
}

fn shift_right(x: U256, s: U256) -> U256 {
    if s >= U256::from(256u64) {
        return U256::ZERO;
    }
    let n = s.to::<u64>() as usize;
    x >> n
}

/// 表达式长度上限：超过后折叠为临时变量名，防止恶意字节码导致字符串指数膨胀。
const MAX_EXPR_LEN: usize = 512;
static EXPR_TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn cap_expr(mut s: String) -> Val {
    if s.len() > MAX_EXPR_LEN {
        let _ = EXPR_TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        // 截断长表达式（保留可读前缀）
        let cut = s.char_indices().take_while(|(i, _)| *i < 80).last().map(|(i, c)| i + c.len_utf8()).unwrap_or(0);
        s.truncate(cut);
        return Val::Sym(format!("{s}… /*expr*/"));
    }
    Val::Sym(s)
}


fn not(a: Val) -> Val {
    if let Val::Const(x) = a {
        Val::Const(!x)
    } else {
        cap_expr(format!("~{}", paren(&Val::Sym(a.sol()))))
    }
}

fn iszero(a: Val) -> Val {
    match a {
        Val::Const(x) => Val::Const(if x.is_zero() { U256::from(1) } else { U256::ZERO }),
        Val::Sym(ref s) if s.starts_with('!') => Val::Sym(s[1..].to_string()),
        other => cap_expr(format!("!{}", paren(&other))),
    }
}

#[derive(Debug, Clone)]
struct Instr {
    pc: usize,
    op: u8,
    push: Option<U256>,
}

fn decode(code: &[u8]) -> Vec<Instr> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < code.len() {
        let op = code[i];
        let mut push = None;
        let mut size = 1usize;
        if (0x60..=0x7f).contains(&op) {
            let n = (op - 0x5f) as usize;
            size += n;
            // EVM 语义：PUSHn 读取 n 字节，字节码提前结束时**右侧补 0**（大端）
            let mut v = [0u8; 32];
            let start = 32 - n.min(32);
            for k in 0..n.min(32) {
                v[start + k] = code.get(i + 1 + k).copied().unwrap_or(0);
            }
            push = Some(U256::from_be_bytes(v));
        } else if op == 0x5f {
            push = Some(U256::ZERO);
        }
        out.push(Instr { pc: i, op, push });
        i += size;
    }
    out
}

#[allow(dead_code)]
fn op_name(op: u8) -> String {
    if (0x60..=0x7f).contains(&op) {
        return format!("PUSH{}", op - 0x5f);
    }
    if (0x80..=0x8f).contains(&op) {
        return format!("DUP{}", op - 0x7f);
    }
    if (0x90..=0x9f).contains(&op) {
        return format!("SWAP{}", op - 0x8f);
    }
    if (0xa0..=0xa4).contains(&op) {
        return format!("LOG{}", op - 0xa0);
    }
    match op {
        0x00 => "STOP",
        0x01 => "ADD",
        0x02 => "MUL",
        0x03 => "SUB",
        0x04 => "DIV",
        0x05 => "SDIV",
        0x06 => "MOD",
        0x07 => "SMOD",
        0x08 => "ADDMOD",
        0x09 => "MULMOD",
        0x0a => "EXP",
        0x0b => "SIGNEXTEND",
        0x10 => "LT",
        0x11 => "GT",
        0x12 => "SLT",
        0x13 => "SGT",
        0x14 => "EQ",
        0x15 => "ISZERO",
        0x16 => "AND",
        0x17 => "OR",
        0x18 => "XOR",
        0x19 => "NOT",
        0x1a => "BYTE",
        0x1b => "SHL",
        0x1c => "SHR",
        0x1d => "SAR",
        0x20 => "KECCAK256",
        0x30 => "ADDRESS",
        0x31 => "BALANCE",
        0x32 => "ORIGIN",
        0x33 => "CALLER",
        0x34 => "CALLVALUE",
        0x35 => "CALLDATALOAD",
        0x36 => "CALLDATASIZE",
        0x37 => "CALLDATACOPY",
        0x38 => "CODESIZE",
        0x39 => "CODECOPY",
        0x3a => "GASPRICE",
        0x3b => "EXTCODESIZE",
        0x3c => "EXTCODECOPY",
        0x3d => "RETURNDATASIZE",
        0x3e => "RETURNDATACOPY",
        0x3f => "EXTCODEHASH",
        0x40 => "BLOCKHASH",
        0x41 => "COINBASE",
        0x42 => "TIMESTAMP",
        0x43 => "NUMBER",
        0x44 => "PREVRANDAO",
        0x45 => "GASLIMIT",
        0x46 => "CHAINID",
        0x47 => "SELFBALANCE",
        0x48 => "BASEFEE",
        0x49 => "BLOBHASH",
        0x4a => "BLOBBASEFEE",
        0x50 => "POP",
        0x51 => "MLOAD",
        0x52 => "MSTORE",
        0x53 => "MSTORE8",
        0x54 => "SLOAD",
        0x55 => "SSTORE",
        0x56 => "JUMP",
        0x57 => "JUMPI",
        0x58 => "PC",
        0x59 => "MSIZE",
        0x5a => "GAS",
        0x5b => "JUMPDEST",
        0x5c => "TLOAD",
        0x5d => "TSTORE",
        0x5e => "MCOPY",
        0x5f => "PUSH0",
        0xf0 => "CREATE",
        0xf1 => "CALL",
        0xf2 => "CALLCODE",
        0xf3 => "RETURN",
        0xf4 => "DELEGATECALL",
        0xf5 => "CREATE2",
        0xfa => "STATICCALL",
        0xfd => "REVERT",
        0xfe => "INVALID",
        0xff => "SELFDESTRUCT",
        _ => "UNKNOWN",
    }
    .to_string()
}

/// 反编译结果。
#[derive(Debug, Clone)]
pub struct Decompiled {
    pub text: String,
    pub functions: usize,
    pub blocks: usize,
    pub notes: Vec<String>,
}

struct Decompiler<'a> {
    instrs: Vec<Instr>,
    blocks: BTreeMap<usize, Block>,
    /// 存储槽 -> (类型, 变量名)
    storage: HashMap<[u8; 32], (String, String)>,
    /// 地址 -> 进入该函数体时停止（外部函数入口集合）
    fn_entries: HashSet<usize>,
    _marker: std::marker::PhantomData<&'a [u8]>,
}

impl<'a> Decompiler<'a> {
    fn new(
        code: &'a [u8],
        cfg: Option<&ControlFlowGraph>,
        functions: &[EvmFunction],
        _names: &HashMap<String, String>,
        storage: &[evmole::StorageRecord],
    ) -> Self {
        let blocks = cfg
            .map(|c| c.blocks.clone())
            .unwrap_or_else(BTreeMap::new);
        let mut storage_map = HashMap::new();
        for rec in storage {
            let full: String = rec.slot.iter().map(|b| format!("{b:02x}")).collect();
            let trimmed = full.trim_start_matches('0');
            let base = if trimmed.is_empty() {
                "0".to_string()
            } else if trimmed.len() <= 8 {
                trimmed.to_string()
            } else {
                format!("{}_{}", &trimmed[..4], &trimmed[trimmed.len() - 4..])
            };
            let ident = if rec.offset > 0 {
                format!("slot_{base}_b{}", rec.offset)
            } else {
                format!("slot_{base}")
            };
            storage_map.insert(rec.slot, (rec.r#type.clone(), ident));
        }
        let fn_entries: HashSet<usize> = functions.iter().map(|f| f.bytecode_offset).collect();
        Self {
            instrs: decode(code),
            blocks,
            storage: storage_map,
            fn_entries,
            _marker: std::marker::PhantomData,
        }
    }

    fn block_at_offset(&self, off: usize) -> Option<usize> {
        if self.blocks.contains_key(&off) {
            return Some(off);
        }
        // 找包含该偏移的块
        self.blocks
            .iter()
            .find(|(_, b)| off >= b.start && off <= b.end)
            .map(|(k, _)| *k)
    }

    fn block_instrs(&self, start: usize) -> Vec<&Instr> {
        let Some(block) = self.blocks.get(&start) else {
            return Vec::new();
        };
        self.instrs
            .iter()
            .filter(|i| i.pc >= block.start && i.pc <= block.end)
            .collect()
    }

    fn storage_ident(&self, slot: &Val) -> Option<&str> {
        if let Val::Const(v) = slot {
            let bytes = v.to_be_bytes::<32>();
            if let Some((_, ident)) = self.storage.get(&bytes) {
                return Some(ident.as_str());
            }
        }
        None
    }

    fn storage_expr(&self, slot: &Val) -> String {
        if let Some(ident) = self.storage_ident(slot) {
            return ident.to_string();
        }
        format!("storage[{}]", fmt_hex_full(slot.as_const().unwrap_or_default()))
    }

    /// 符号执行一个基本块，返回（语句列表，结束条件，分支条件）。
    fn exec_block(&self, start: usize, in_stack: Vec<Val>) -> (Vec<String>, Term, Option<Val>) {
        let mut stack = in_stack;
        let mut mem: HashMap<U256, Val> = HashMap::new();
        let mut stmts: Vec<String> = Vec::new();
        let mut branch_cond: Option<Val> = None;
        let mut term = Term::Fallthrough;

        let push = |stack: &mut Vec<Val>, v: Val| {
            if stack.len() < 1024 {
                stack.push(v);
            }
        };

        for ins in self.block_instrs(start) {
            let op = ins.op;
            if let Some(p) = ins.push {
                push(&mut stack, Val::Const(p));
                continue;
            }
            match op {
                0x00 => {
                    term = Term::Stop;
                    break;
                }
                0x01 | 0x02 | 0x03 | 0x04 | 0x05 | 0x06 | 0x07 | 0x10 | 0x11 | 0x12 | 0x13
                | 0x14 | 0x16 | 0x17 | 0x18 | 0x1b | 0x1c | 0x1d => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let b = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let v = match op {
                        0x01 => bin("+", a, b),
                        0x02 => bin("*", a, b),
                        0x03 => bin("-", a, b),
                        0x04 => bin("/", a, b),
                        0x05 => bin("/", a, b), // SDIV 简化
                        0x06 => bin("%", a, b),
                        0x07 => bin("%", a, b), // SMOD 简化
                        0x10 => bin("<", a, b),
                        0x11 => bin(">", a, b),
                        0x12 => bin("<", a, b), // SLT 简化
                        0x13 => bin(">", a, b), // SGT 简化
                        0x14 => bin("==", a, b),
                        0x16 => bin("&", a, b),
                        0x17 => bin("|", a, b),
                        0x18 => bin("^", a, b),
                        0x1b => bin("<<", b, a),
                        0x1c => bin(">>", b, a),
                        0x1d => bin(">>", b, a),
                        _ => Val::Sym("_".into()),
                    };
                    push(&mut stack, v);
                }
                0x08 | 0x09 => {
                    let _a = stack.pop();
                    let _b = stack.pop();
                    let _c = stack.pop();
                    push(&mut stack, Val::Sym("addmod/mulmod(...)".into()));
                }
                0x0a => {
                    let base = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let exp = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, bin("**", base, exp));
                }
                0x0b => {
                    let _b = stack.pop();
                    let x = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("signextend({})", x.sol())));
                }
                0x15 => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, iszero(a));
                }
                0x19 => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, not(a));
                }
                0x1a => {
                    let i = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let x = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("byte({}, {})", i.sol(), x.sol())));
                }
                0x20 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let size = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let expr = mem.get(&off.as_const().unwrap_or_default()).map(|v| v.sol());
                    let txt = expr.unwrap_or_else(|| format!("keccak256(mem[{}], {})", off.sol(), size.sol()));
                    push(&mut stack, Val::Sym(txt));
                }
                0x30 => push(&mut stack, Val::Sym("address(this)".into())),
                0x31 => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("{}.balance", a.sol())));
                }
                0x32 => push(&mut stack, Val::Sym("tx.origin".into())),
                0x33 => push(&mut stack, Val::Sym("msg.sender".into())),
                0x34 => push(&mut stack, Val::Sym("msg.value".into())),
                0x35 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let v = match off.as_const() {
                        Some(c) => {
                            if c >= U256::from(u64::MAX) {
                                Val::Sym("calldataload(?)".into())
                            } else {
                                let n = c.to::<u64>();
                                if n >= 4 && (n - 4) % 32 == 0 {
                                    Val::Arg(((n - 4) / 32) as usize)
                                } else if n == 0 {
                                    Val::Sym("msg.data[0..32]".into())
                                } else {
                                    Val::Sym(format!("calldataload({n})"))
                                }
                            }
                        }
                        None => Val::Sym(format!("calldataload({})", off.sol())),
                    };
                    push(&mut stack, v);
                }
                0x36 => push(&mut stack, Val::Sym("msg.data.length".into())),
                0x37 => {
                    let dest = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let src = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let len = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    if let (Some(d), Some(s), Some(l)) = (dest.as_const(), src.as_const(), len.as_const()) {
                        // 限制内存拷贝长度，防止恶意大常量
                        if l <= U256::from(4096u64) && s == U256::from(4u64) && d == U256::ZERO {
                            let words = l.to::<u64>() / 32;
                            for i in 0..words.min(16) {
                                mem.insert(U256::from(i * 32), Val::Arg(i as usize));
                            }
                        }
                    }
                }
                0x38 => push(&mut stack, Val::Sym("codesize".into())),
                0x39 => {
                    let _dest = stack.pop();
                    let _src = stack.pop();
                    let _len = stack.pop();
                }
                0x3a => push(&mut stack, Val::Sym("tx.gasprice".into())),
                0x3b => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("{}.code.length", a.sol())));
                }
                0x3c => {
                    for _ in 0..4 {
                        stack.pop();
                    }
                }
                0x3d => push(&mut stack, Val::Sym("returndatasize()".into())),
                0x3e => {
                    for _ in 0..3 {
                        stack.pop();
                    }
                }
                0x3f => {
                    let a = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("{}.codehash", a.sol())));
                }
                0x40 => {
                    let _n = stack.pop();
                    push(&mut stack, Val::Sym("blockhash(...)".into()));
                }
                0x41 => push(&mut stack, Val::Sym("block.coinbase".into())),
                0x42 => push(&mut stack, Val::Sym("block.timestamp".into())),
                0x43 => push(&mut stack, Val::Sym("block.number".into())),
                0x44 => push(&mut stack, Val::Sym("block.prevrandao".into())),
                0x45 => push(&mut stack, Val::Sym("block.gaslimit".into())),
                0x46 => push(&mut stack, Val::Sym("block.chainid".into())),
                0x47 => push(&mut stack, Val::Sym("address(this).balance".into())),
                0x48 => push(&mut stack, Val::Sym("block.basefee".into())),
                0x49 | 0x4a => push(&mut stack, Val::Sym("blob".into())),
                0x50 => {
                    stack.pop();
                }
                0x51 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let v = match off.as_const() {
                        Some(c) => mem
                            .get(&c)
                            .cloned()
                            .unwrap_or_else(|| Val::Sym(format!("mem[{c}]"))),
                        None => Val::Sym(format!("mload({})", off.sol())),
                    };
                    push(&mut stack, v);
                }
                0x52 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    if let Some(c) = off.as_const() {
                        if mem.len() < 512 {
                            mem.insert(c, val.clone());
                        }
                        // 常见 Solidity 空闲内存指针 0x40 更新不输出
                        if c != U256::from(0x40u64) {
                            stmts.push(format!("mem[{}] = {};", fmt_num(c), val.sol()));
                        }
                    } else {
                        stmts.push(format!("mstore({}, {});", off.sol(), val.sol()));
                    }
                }
                0x53 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    stmts.push(format!("mstore8({}, {});", off.sol(), val.sol()));
                }
                0x54 => {
                    let slot = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(self.storage_expr(&slot)));
                }
                0x55 => {
                    let slot = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    stmts.push(format!("{} = {};", self.storage_expr(&slot), val.sol()));
                }
                0x56 => {
                    stack.pop();
                    term = Term::Jump;
                    break;
                }
                0x57 => {
                    stack.pop();
                    branch_cond = stack.pop();
                    term = Term::Jumpi;
                    break;
                }
                0x58 => push(&mut stack, Val::Const(U256::from(ins.pc))),
                0x59 => push(&mut stack, Val::Sym("msize()".into())),
                0x5a => push(&mut stack, Val::Sym("gasleft()".into())),
                0x5b => {}
                0x5c => {
                    let slot = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    push(&mut stack, Val::Sym(format!("tstorage[{}]", slot.sol())));
                }
                0x5d => {
                    let slot = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    stmts.push(format!("tstorage[{}] = {};", slot.sol(), val.sol()));
                }
                0x5e => {
                    for _ in 0..3 {
                        stack.pop();
                    }
                }
                0x80..=0x8f => {
                    let n = (op - 0x7f) as usize;
                    if stack.len() >= n {
                        let v = stack[stack.len() - n].clone();
                        push(&mut stack, v);
                    }
                }
                0x90..=0x9f => {
                    let n = (op - 0x8f) as usize;
                    let len = stack.len();
                    if len > n {
                        stack.swap(len - 1, len - 1 - n);
                    }
                }
                0xa0..=0xa4 => {
                    let n = (op - 0xa0) as usize;
                    let _off = stack.pop();
                    let _size = stack.pop();
                    let mut topics = Vec::new();
                    for _ in 0..n {
                        topics.push(stack.pop().map(|v| v.sol()).unwrap_or_else(|| "_".into()));
                    }
                    stmts.push(format!("emit log{}({}, {});", n, topics.join(", "), "data"));
                }
                0xf0 | 0xf5 => {
                    let _val = stack.pop();
                    let _off = stack.pop();
                    let _size = stack.pop();
                    push(&mut stack, Val::Sym("address(create(...))".into()));
                }
                0xf1 | 0xf2 => {
                    let _gas = stack.pop();
                    let addr = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let _args_off = stack.pop();
                    let _args_size = stack.pop();
                    let _ret_off = stack.pop();
                    let _ret_size = stack.pop();
                    stmts.push(format!("(bool ok, ) = {}.call{{value: {}}}(...);", addr.sol(), val.sol()));
                    push(&mut stack, Val::Sym("ok".into()));
                }
                0xf4 | 0xfa => {
                    let _gas = stack.pop();
                    let addr = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let _args_off = stack.pop();
                    let _args_size = stack.pop();
                    let _ret_off = stack.pop();
                    let _ret_size = stack.pop();
                    let kind = if op == 0xfa { "staticcall" } else { "delegatecall" };
                    stmts.push(format!("(bool ok, ) = {}.{}(...);", addr.sol(), kind));
                    push(&mut stack, Val::Sym("ok".into()));
                }
                0xf3 => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let size = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = match off.as_const() {
                        Some(c) => mem.get(&c).cloned(),
                        None => None,
                    };
                    term = Term::Return(val, size.sol());
                    break;
                }
                0xfd => {
                    let off = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let size = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    let val = match off.as_const() {
                        Some(c) => mem.get(&c).cloned(),
                        None => None,
                    };
                    term = Term::Revert(val); let _ = size;
                    break;
                }
                0xfe => {
                    term = Term::Invalid;
                    break;
                }
                0xff => {
                    let who = stack.pop().unwrap_or_else(|| Val::Sym("_".into()));
                    term = Term::SelfDestruct(who);
                    break;
                }
                _ => {}
            }
        }
        (stmts, term, branch_cond)
    }

    fn format_body(&self, entry: usize, f: &EvmFunction, arg_count: usize) -> (Vec<String>, usize) {
        let mut out: Vec<String> = Vec::new();
        let mut visited: HashSet<usize> = HashSet::new();
        let mut stack_depth_guard = 0usize;
        // 入口可能不在块起点：找包含入口的块
        let root = self.block_at_offset(entry).unwrap_or(entry);
        let mut init_stack: Vec<Val> = Vec::new();
        // 函数参数进入时通常在内存/calldata 里；根据 ABI 参数个数给出占位
        let _ = arg_count;
        self.emit_block(
            root,
            &mut init_stack,
            &mut visited,
            &mut out,
            0,
            &mut stack_depth_guard,
            f,
        );
        (out, visited.len())
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_block(
        &self,
        start: usize,
        in_stack: &mut Vec<Val>,
        visited: &mut HashSet<usize>,
        out: &mut Vec<String>,
        depth: usize,
        guard: &mut usize,
        f: &EvmFunction,
    ) {
        if depth > MAX_DEPTH || *guard > MAX_BLOCKS_PER_FN || visited.len() > MAX_BLOCKS_PER_FN {
            out.push(format!("// [truncated] block 0x{start:x}"));
            return;
        }
        *guard += 1;
        if visited.contains(&start) {
            out.push(format!("// jump to block 0x{start:x} (loop)"));
            return;
        }
        visited.insert(start);
        let Some(block) = self.blocks.get(&start).cloned() else {
            out.push(format!("// block 0x{start:x} not found"));
            return;
        };

        let (stmts, term, cond) = self.exec_block(start, std::mem::take(in_stack));
        let indent = "    ".repeat(depth + 1);
        for s in &stmts {
            out.push(format!("{indent}{s}"));
        }
        let next_after = |b: &Block| -> Option<usize> {
            match &b.btype {
                BlockType::Jump { to } => Some(*to),
                BlockType::Jumpi { true_to, false_to } => Some(*true_to).filter(|t| *t != 0).or(Some(*false_to)),
                _ => None,
            }
        };

        // 终止/跳转处理
        match &block.btype {
            BlockType::Terminate { success } => {
                match term {
                    Term::Return(val, size) => {
                        if let Some(v) = val {
                            out.push(format!("{indent}return {};", v.sol()));
                        } else {
                            out.push(format!("{indent}return_data({size});"));
                        }
                    }
                    Term::Revert(val) => {
                        if let Some(v) = val {
                            out.push(format!("{indent}revert({});", v.sol()));
                        } else {
                            out.push(format!("{indent}revert();"));
                        }
                    }
                    Term::SelfDestruct(who) => {
                        out.push(format!("{indent}selfdestruct({});", who.sol()));
                    }
                    Term::Invalid => out.push(format!("{indent}revert(); // invalid opcode")),
                    Term::Stop => out.push(format!("{indent}return;")),
                    Term::Fallthrough => {
                        if !*success {
                            out.push(format!("{indent}revert(); // terminates"));
                        } else {
                            out.push(format!("{indent}return;"));
                        }
                    }
                    _ => {}
                }
            }
            BlockType::Jump { to } => {
                if self.fn_entries.contains(to) && !self.fn_entries.contains(&start) {
                    out.push(format!("{indent}// jump to function @ 0x{to:x}"));
                } else if *to == 0 {
                    out.push(format!("{indent}// jump to dispatcher"));
                } else if visited.contains(to) {
                    out.push(format!("{indent}// loop to block 0x{to:x} (continue)"));
                } else if depth < MAX_DEPTH {
                    // 顺序语句（同层缩进）
                    self.emit_block(*to, &mut Vec::new(), visited, out, depth, guard, f);
                }
            }
            BlockType::Jumpi { true_to, false_to } => {
                let cond_txt = cond
                    .map(|c| c.sol())
                    .unwrap_or_else(|| format!("cond_{:x}", start));
                let mut then_out = Vec::new();
                let mut else_out = Vec::new();
                if self.fn_entries.contains(true_to) {
                    then_out.push(format!("{}// jump to function @ 0x{:x}", "    ".repeat(depth + 2), true_to));
                } else if *true_to == 0 || visited.contains(true_to) {
                    then_out.push(format!("{}// goto block 0x{:x}", "    ".repeat(depth + 2), true_to));
                } else if depth < MAX_DEPTH {
                    self.emit_block(*true_to, &mut Vec::new(), visited, &mut then_out, depth + 1, guard, f);
                }
                if self.fn_entries.contains(false_to) {
                    else_out.push(format!("{}// jump to function @ 0x{:x}", "    ".repeat(depth + 2), false_to));
                } else if *false_to == 0 || visited.contains(false_to) {
                    else_out.push(format!("{}// goto block 0x{:x}", "    ".repeat(depth + 2), false_to));
                } else if depth < MAX_DEPTH {
                    self.emit_block(*false_to, &mut Vec::new(), visited, &mut else_out, depth + 1, guard, f);
                }
                // 若分支只是跳过一块继续执行（if 无 else），紧凑输出
                out.push(format!("{indent}if ({cond_txt}) {{"));
                out.extend(then_out);
                if !else_out.is_empty()
                    && !(else_out.len() == 1
                        && (else_out[0].contains("goto block") || else_out[0].contains("jump to function")))
                {
                    out.push(format!("{indent}}} else {{"));
                    out.extend(else_out);
                }
                out.push(format!("{indent}}}"));
            }
            BlockType::DynamicJump { to } => {
                let targets: Vec<usize> = to.iter().filter_map(|d| d.to).collect();
                let _ = next_after(&block);
                if targets.is_empty() {
                    out.push(format!("{indent}// dynamic jump (unresolved)"));
                } else {
                    for t in targets {
                        if visited.contains(&t) {
                            out.push(format!("{indent}// case -> block 0x{t:x} (loop)"));
                        } else if depth < MAX_DEPTH {
                            out.push(format!("{indent}// case 0x{t:x}:"));
                            self.emit_block(t, &mut Vec::new(), visited, out, depth, guard, f);
                        }
                    }
                }
            }
            BlockType::DynamicJumpi { true_to, false_to } => {
                let targets: Vec<usize> = true_to.iter().filter_map(|d| d.to).collect();
                out.push(format!("{indent}// conditional dynamic jump"));
                for t in targets {
                    if !visited.contains(&t) && depth < MAX_DEPTH {
                        self.emit_block(t, &mut Vec::new(), visited, out, depth, guard, f);
                    }
                }
                if !visited.contains(false_to) && depth < MAX_DEPTH {
                    self.emit_block(*false_to, &mut Vec::new(), visited, out, depth, guard, f);
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
enum Term {
    Stop,
    Return(Option<Val>, String),
    Revert(Option<Val>),
    SelfDestruct(Val),
    Invalid,
    Jump,
    Jumpi,
    Fallthrough,
}

fn hex_selector(sel: &[u8; 4]) -> String {
    format!("0x{}", sel.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn split_signature(sig: &str) -> (String, String) {
    if let Some(idx) = sig.find('(') {
        let name = sig[..idx].trim().to_string();
        let args = sig[idx + 1..].trim_end_matches(')').trim().to_string();
        if !name.is_empty()
            && name.len() <= 64
            && !name.as_bytes()[0].is_ascii_digit()
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return (name, args);
        }
    }
    (String::new(), String::new())
}

fn sanitize_type(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return "uint256".into();
    }
    let normalized = t.replace(' ', "");
    if normalized
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '[' | ']' | '(' | ')' | ',' | '$' | '=' | '>'))
    {
        normalized
    } else {
        "bytes32".into()
    }
}

fn type_is_simple(ty: &str) -> bool {
    !ty.starts_with("mapping(") && !ty.ends_with("[]") && ty != "bytes" && ty != "string"
}

/// 4byte 查询（失败或超时返回空 map，不阻塞反编译）。
fn is_hex_selector(s: &str) -> bool {
    s.len() == 10
        && s.starts_with("0x")
        && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_signature(sig: &str) -> bool {
    if sig.len() > 256 {
        return false;
    }
    let Some(idx) = sig.find('(') else { return false };
    let name = &sig[..idx];
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphanumeric() || b == b'_' || b == b'$' && i > 0)
        || name.as_bytes()[0].is_ascii_digit()
    {
        return false;
    }
    let args = &sig[idx + 1..];
    if !args.ends_with(')') {
        return false;
    }
    let inner = &args[..args.len() - 1];
    inner.len() <= 160
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'[' | b']' | b'(' | b')' | b',' | b' '))
}

pub async fn lookup_signatures(selectors: &[String]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    // 4byte 外呼硬上限：最多前 150 个 selector（3 批），并只发送合法 0x+8hex
    let valid: Vec<String> = selectors
        .iter()
        .filter(|s| is_hex_selector(s))
        .take(150)
        .cloned()
        .collect();
    if valid.is_empty() {
        return out;
    }
    let selectors = valid.as_slice();
    // 独立短超时客户端：4byte 是外部服务，不可拖慢反编译
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(4))
        .user_agent(concat!("scanevm-api/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    for chunk in selectors.chunks(50) {
        let q = chunk.join(",");
        let url = format!(
            "https://api.4byte.sourcify.dev/signature-database/v1/lookup?function={q}&filter=true"
        );
        let res = client.get(&url).send().await;
        let Ok(resp) = res else { continue };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(body) = resp.json::<serde_json::Value>().await else { continue };
        let funcs = body
            .get("result")
            .and_then(|r| r.get("function"))
            .and_then(|f| f.as_object());
        let Some(funcs) = funcs else { continue };
        for (sel, entries) in funcs {
            let Some(arr) = entries.as_array() else { continue };
            for e in arr {
                if e.get("filtered").and_then(|v| v.as_bool()) == Some(true) {
                    continue;
                }
                if let Some(name) = e.get("name").and_then(|v| v.as_str()) {
                    if valid_signature(name) {
                        let (n, _) = split_signature(name);
                        if !n.is_empty() {
                            out.insert(sel.to_ascii_lowercase(), name.to_string());
                            break;
                        }
                    }
                }
            }
        }
    }
    out
}

/// 同步反编译入口（在 spawn_blocking 中调用）。
pub fn decompile_contract(
    code: &[u8],
    chain_name: &str,
    chain_id: u64,
    address: &str,
    codehash: &str,
    names: &HashMap<String, String>,
) -> Decompiled {
    let mut notes = Vec::new();
    let info = contract_info(
        ContractInfoArgs::new(code)
            .with_selectors()
            .with_arguments()
            .with_state_mutability()
            .with_storage()
            .with_metadata()
            .with_proxy()
            .with_control_flow_graph(),
    );

    let evmole::Contract {
        functions: functions_opt,
        storage: storage_opt,
        control_flow_graph,
        proxy,
        ..
    } = info;
    let mut functions = functions_opt.unwrap_or_default();
    let storage = storage_opt.unwrap_or_default();
    functions.sort_by(|a, b| {
        a.bytecode_offset
            .cmp(&b.bytecode_offset)
            .then(a.selector.cmp(&b.selector))
    });
    let d = Decompiler::new(
        code,
        control_flow_graph.as_ref(),
        &functions,
        names,
        &storage,
    );

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "// {chain_name} (chain {chain_id}) {address}: decompiled from its bytecode. Not guaranteed to be 100% accurate; for learning and reference only."
    ));
    lines.push(format!(
        "// {} bytes · codehash {} · evmole analysis",
        code.len(),
        codehash
    ));
    if let Some(fl) = proxy.as_ref() {
        if !fl.is_empty() {
            notes.push("proxy hints present".into());
        }
    }
    lines.push(String::new());

    let mut body_lines: Vec<String> = Vec::new();
    let mut is_abstract = false;
    let mut fn_count = 0usize;
    let mut block_count = 0usize;

    if !storage.is_empty() {
        body_lines.push("    // ---------------------------------------------------------------- storage".into());
        for rec in &storage {
            if !type_is_simple(&rec.r#type) {
                continue;
            }
            let (_, ident) = d
                .storage
                .get(&rec.slot)
                .cloned()
                .unwrap_or_else(|| ("uint256".into(), "slot".into()));
            let slot_hex = format!("0x{}", rec.slot.iter().map(|b| format!("{b:02x}")).collect::<String>());
            body_lines.push(format!(
                "    // slot {} ({}), byte {}",
                fmt_hex_full(U256::from_be_bytes(rec.slot)),
                rec.r#type,
                rec.offset
            ));
            let ty = sanitize_type(&rec.r#type);
            let _ = slot_hex;
            body_lines.push(format!("    {ty} internal {ident};"));
        }
        body_lines.push(String::new());
    }

    // fallback / receive 简化：如果 functions 为空但字节码非空，生成一个 fallback
    if functions.is_empty() {
        is_abstract = true;
        body_lines.push("    // no ABI functions detected".into());
    } else {
        for f in &functions {
            let sel = hex_selector(&f.selector);
            let full = names.get(&sel);
            let (name, args_from_sig) = full.map(|s| split_signature(s)).unwrap_or_default();
            let name = if name.is_empty() {
                format!("fn_{}", &sel[2..])
            } else {
                name
            };
            let args = match &f.arguments {
                Some(list) if !list.is_empty() => list.iter().map(|t| t.to_string()).collect::<Vec<_>>().join(", "),
                _ => args_from_sig.clone(),
            };
            let mut arg_names: Vec<String> = Vec::new();
            {
                let mut depth = 0i32;
                let mut cur = String::new();
                for ch in args.chars() {
                    match ch {
                        '(' => { depth += 1; cur.push(ch); }
                        ')' => { depth -= 1; cur.push(ch); }
                        ',' if depth == 0 => {
                            arg_names.push(format!("{} arg{}", sanitize_type(&cur), arg_names.len()));
                            cur.clear();
                        }
                        _ => cur.push(ch),
                    }
                }
                if !cur.trim().is_empty() {
                    arg_names.push(format!("{} arg{}", sanitize_type(&cur), arg_names.len()));
                }
            }
            let mutability = match f.state_mutability {
                Some(evmole::StateMutability::Pure) => " pure",
                Some(evmole::StateMutability::View) => " view",
                Some(evmole::StateMutability::Payable) => " payable",
                _ => "",
            };
            let mut sig_line = format!("    // {sel}");
            if let Some(full) = full {
                sig_line.push_str(&format!(" {full}"));
            }
            body_lines.push(sig_line);
            body_lines.push(format!(
                "    function {name}({}) external{mutability} {{",
                arg_names.join(", ")
            ));

            let entry = d.block_at_offset(f.bytecode_offset).unwrap_or(f.bytecode_offset);
            let (stmts, visited) = d.format_body(entry, f, arg_names.len());
            fn_count += 1;
            block_count += visited;
            if stmts.is_empty() {
                body_lines.push("        // (no statements; see bytecode.asm)".into());
            } else {
                for s in stmts {
                    body_lines.push(s);
                }
            }
            if body_lines.len() >= MAX_STATS_LINES {
                body_lines.push("    // [truncated: output limit]".into());
                break;
            }
            body_lines.push("    }".into());
            body_lines.push(String::new());
        }
    }

    if is_abstract {
        lines.push("abstract contract Unverified {".into());
    } else {
        lines.push("contract Unverified {".into());
    }
    if lines.len() + body_lines.len() > MAX_STATS_LINES {
        body_lines.truncate(MAX_STATS_LINES.saturating_sub(lines.len() + 2));
        body_lines.push("    // [truncated: output limit]".into());
    }
    lines.extend(body_lines);
    lines.push("}".into());

    Decompiled {
        text: lines.join("\n"),
        functions: fn_count,
        blocks: block_count,
        notes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_push0_and_ops() {
        let code = [0x5f, 0x60, 0x2a, 0x01, 0x56, 0x5b];
        let ins = decode(&code);
        assert_eq!(ins.len(), 5);
        assert_eq!(ins[0].op, 0x5f);
        assert_eq!(ins[1].push, Some(U256::from(0x2a)));
        assert_eq!(op_name(ins[2].op), "ADD");
    }

    #[test]
    fn bin_folds_constants() {
        let v = bin("+", Val::Const(U256::from(2)), Val::Const(U256::from(3)));
        assert_eq!(v.sol(), "5");
        let v2 = bin("*", Val::Const(U256::from(0)), Val::Sym("x".into()));
        assert_eq!(v2.sol(), "0");
        let v3 = bin("-", Val::Sym("x".into()), Val::Const(U256::ZERO));
        assert_eq!(v3.sol(), "x");
    }

    #[test]
    fn decompiles_simple_storage_setter_and_getter() {
        // Minimal runtime bytecode:
        // 0x00: PUSH1 0x00 CALLDATALOAD PUSH1 0xe0 SHR -> selector
        //      DUP1 PUSH4 0x12345678 EQ PUSH1 0x20 JUMPI
        //      PUSH1 0x00 SLOAD PUSH1 0x40 MSTORE PUSH1 0x20 PUSH1 0x40 RETURN
        // 0x20: JUMPDEST PUSH1 0x00 CALLDATALOAD ... (fallthrough) STOP
        // 实际只验证函数名/结构可生成
        let code: Vec<u8> = vec![
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x80, 0x63, 0x12, 0x34, 0x56, 0x78, 0x14, 0x60, 0x20,
            0x57, 0x60, 0x00, 0x54, 0x60, 0x40, 0x52, 0x60, 0x20, 0x60, 0x40, 0xf3, 0x5b, 0x00,
        ];
        let names = HashMap::new();
        let out = decompile_contract(&code, "ethereum", 1, "0x0000000000000000000000000000000000000001", "0xabc", &names);
        assert!(out.text.contains("contract Unverified"));
        assert!(out.text.contains("// 0x12345678"));
    }

    #[test]
    fn signature_split_and_type_sanitize() {
        assert_eq!(split_signature("transfer(address,uint256)"), ("transfer".into(), "address,uint256".into()));
        assert_eq!(split_signature("bad name()") .0, "");
        assert_eq!(sanitize_type("mapping(address => uint256)"), "mapping(address=>uint256)");
        assert_eq!(sanitize_type("uint256"), "uint256");
    }
}


#[cfg(test)]
mod real_tests {
    use super::*;

    #[test]
    #[ignore]
    fn decompiles_real_har_bytecode() {
        let hex = match std::fs::read_to_string("/tmp/har_code.hex") {
            Ok(h) => h,
            Err(_) => return,
        };
        let raw = hex.trim().trim_start_matches("0x");
        let bytes: Vec<u8> = (0..raw.len() / 2)
            .map(|i| u8::from_str_radix(&raw[i * 2..i * 2 + 2], 16).unwrap())
            .collect();
        let mut names = HashMap::new();
        names.insert("0x06fdde03".to_string(), "name()".to_string());
        names.insert("0x095ea7b3".to_string(), "approve(address,uint256)".to_string());
        let out = decompile_contract(
            &bytes,
            "bsc",
            56,
            "0xcd56Be7E2ffE531CeEE7095CF1Bb53d5B836332B",
            "0x9f3d8a538690e2bcb67749e91f0bd4de2e001182811edec0433acbd04c42c752",
            &names,
        );
        println!("functions={} blocks={} lines={}", out.functions, out.blocks, out.text.lines().count());
        println!("{}", out.text.lines().take(160).collect::<Vec<_>>().join("\n"));
        assert!(out.functions > 5);
        assert!(out.text.contains("contract Unverified"));
    }
}


#[cfg(test)]
mod edge_tests {
    use super::*;

    #[test]
    fn arithmetic_edges_do_not_panic() {
        assert_eq!(bin("/", Val::Const(U256::from(5)), Val::Const(U256::ZERO)).sol(), "0");
        assert_eq!(bin("%", Val::Const(U256::from(5)), Val::Const(U256::ZERO)).sol(), "0");
        assert_eq!(shift_left(U256::from(1), U256::from(300)).is_zero(), true);
        assert_eq!(shift_right(U256::from(1), U256::from(300)).is_zero(), true);
        let big = U256::MAX;
        assert_eq!(bin("+", Val::Const(big), Val::Const(U256::from(1))).sol(), "0");
    }

    #[test]
    fn push_truncated_pads_right_zero() {
        // PUSH2 with only one byte present => 0x1200
        let ins = decode(&[0x61, 0x12]);
        assert_eq!(ins[0].push, Some(U256::from(0x1200)));
    }

    #[test]
    fn long_expression_is_capped() {
        let mut v = Val::Sym("a".repeat(400));
        for _ in 0..5 {
            v = bin("+", v, Val::Sym("b".repeat(400)));
        }
        assert!(v.sol().len() <= 520, "expr must be bounded, got {}", v.sol().len());
    }

    #[test]
    fn signature_validation() {
        assert!(valid_signature("transfer(address,uint256)"));
        assert!(!valid_signature("transfer(address,uint256)\n"));
        assert!(!valid_signature("bad name(uint256)"));
        assert!(!valid_signature(&format!("f({})", "a".repeat(300))));
        assert!(is_hex_selector("0x12345678"));
        assert!(!is_hex_selector("0x1234567"));
        assert!(!is_hex_selector("0xzzzzzzzz"));
    }
}
