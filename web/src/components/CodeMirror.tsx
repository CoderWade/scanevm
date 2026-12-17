import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { solidity } from "@replit/codemirror-lang-solidity";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";

export interface CursorPos {
  line: number;
  col: number;
}

export interface CodeMirrorProps {
  value: string;
  language?: string;
  dark: boolean;
  searchSignal?: number;
  onReady?: (view: EditorView) => void;
  onCursor?: (pos: CursorPos) => void;
}

// GitHub Primer-like highlighting, colours from CSS variables (--pl-*).
const githubHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: "var(--pl-k)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--pl-c)", fontStyle: "italic" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--pl-s)" },
  { tag: [t.number, t.bool, t.null, t.integer, t.float], color: "var(--pl-c1)" },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: "var(--pl-en)" },
  { tag: [t.propertyName, t.attributeName, t.labelName], color: "var(--pl-c1)" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "var(--pl-v)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--pl-en)" },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: "var(--pl-mi)" },
  { tag: [t.meta, t.processingInstruction], color: "var(--pl-c)" },
  { tag: t.invalid, color: "var(--err)" },
]);

const themeFor = (dark: boolean) =>
  EditorView.theme(
    {
      "&": {
        height: "100%",
        fontSize: "12.5px",
        backgroundColor: "var(--bg)",
        color: "var(--fg)",
      },
      ".cm-scroller": {
        fontFamily:
          'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
        lineHeight: "1.55",
        overflow: "auto",
      },
      ".cm-content": { caretColor: "var(--fg)" },
      ".cm-gutters": {
        backgroundColor: "var(--bg)",
        color: "var(--gutter)",
        border: "none",
      },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 8px", minWidth: "28px" },
      ".cm-activeLine": { backgroundColor: "var(--active)" },
      ".cm-activeLineGutter": { backgroundColor: "var(--active)", color: "var(--fg)" },
      ".cm-selectionBackground, ::selection": {
        backgroundColor: "var(--sel) !important",
      },
      ".cm-focused .cm-selectionBackground": {
        backgroundColor: "var(--sel) !important",
      },
      ".cm-panels": {
        backgroundColor: "var(--panel)",
        color: "var(--fg)",
        borderBottom: "1px solid var(--border)",
      },
      ".cm-panels input, .cm-panels button": {
        backgroundColor: "var(--bg)",
        color: "var(--fg)",
        border: "1px solid var(--border)",
        borderRadius: "6px",
        padding: "2px 6px",
      },
      ".cm-searchMatch": {
        backgroundColor: "var(--match)",
        outline: "1px solid var(--match-border)",
      },
      ".cm-searchMatch.cm-searchMatch-selected": {
        backgroundColor: "var(--match-sel)",
      },
    },
    { dark }
  );

function languageExt(language?: string) {
  const l = (language || "").toLowerCase();
  try {
    if (l.includes("solidity")) return solidity;
    if (l.includes("vyper")) return python();
    if (l.includes("json")) return json();
  } catch {
    /* fall through to plain text */
  }
  return [];
}

export default function CodeViewer({
  value,
  language,
  dark,
  searchSignal,
  onReady,
  onCursor,
}: CodeMirrorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onReadyRef = useRef(onReady);
  const onCursorRef = useRef(onCursor);
  onReadyRef.current = onReady;
  onCursorRef.current = onCursor;

  // Recreate editor when language/theme/file changes (value identity changes per selected file).
  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        history(),
        syntaxHighlighting(githubHighlight),
        languageExt(language),
        // 只读但保留可编辑 DOM：代码区可聚焦、可点击拖选、⌘A 全选、⌘C 复制。
        EditorState.readOnly.of(true),
        // 只读但保留选区；移动端不弹软键盘
        EditorView.contentAttributes.of({ inputmode: "none", autocapitalize: "off", spellcheck: "false" }),
        themeFor(dark),
        EditorView.lineWrapping,
        EditorView.updateListener.of((u) => {
          if (!u.selectionSet && !u.docChanged) return;
          const head = u.state.selection.main.head;
          const line = u.state.doc.lineAt(head);
          onCursorRef.current?.({ line: line.number, col: head - line.from + 1 });
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    onReadyRef.current?.(view);
    onCursorRef.current?.({ line: 1, col: 1 });
    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, language, dark]);

  useEffect(() => {
    if (!searchSignal || !viewRef.current) return;
    openSearchPanel(viewRef.current);
  }, [searchSignal]);

  return <div className="code-host" ref={hostRef} />;
}
