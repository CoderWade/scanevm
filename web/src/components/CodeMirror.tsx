import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { solidity } from "@replit/codemirror-lang-solidity";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";

export interface CodeMirrorProps {
  value: string;
  language?: string;
  dark: boolean;
  searchSignal?: number;
  onReady?: (view: EditorView) => void;
}

const themeFor = (dark: boolean) =>
  EditorView.theme(
    {
      "&": {
        height: "100%",
        fontSize: "12.5px",
        backgroundColor: "var(--code-bg)",
        color: "var(--code-fg)",
      },
      ".cm-scroller": {
        fontFamily:
          'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
        lineHeight: "1.55",
        overflow: "auto",
      },
      ".cm-content": { caretColor: "var(--accent)" },
      ".cm-gutters": {
        backgroundColor: "var(--code-gutter-bg)",
        color: "var(--code-gutter-fg)",
        border: "none",
        borderRight: "1px solid var(--border)",
      },
      ".cm-activeLine": { backgroundColor: "var(--code-active)" },
      ".cm-activeLineGutter": { backgroundColor: "var(--code-active)" },
      ".cm-selectionBackground, ::selection": {
        backgroundColor: "var(--code-selection) !important",
      },
      ".cm-panels": {
        backgroundColor: "var(--panel)",
        color: "var(--fg)",
        borderBottom: "1px solid var(--border)",
      },
      ".cm-panels input, .cm-panels button": {
        backgroundColor: "var(--surface)",
        color: "var(--fg)",
        border: "1px solid var(--border)",
        borderRadius: "6px",
        padding: "2px 6px",
      },
      ".cm-searchMatch": {
        backgroundColor: "var(--match)",
        outline: "1px solid var(--match-border)",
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
}: CodeMirrorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  // Recreate editor when language/theme/file changes (value identity changes per selected file).
  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        history(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        languageExt(language),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        themeFor(dark),
        EditorView.lineWrapping,
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    onReadyRef.current?.(view);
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
