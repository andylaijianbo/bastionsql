import { useEffect, useRef } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { sql, PostgreSQL, MySQL, SQLite } from "@codemirror/lang-sql";
import { oneDark } from "@codemirror/theme-one-dark";
import { usesBacktickIdentifiers } from "../api/client";
import type { ThemeMode } from "../theme";

interface SqlEditorProps {
  value: string;
  onChange: (next: string) => void;
  dialect?: string;
  readOnly?: boolean;
  height?: string;
  theme?: ThemeMode;
}

function buildSqlExtension(dialect: string) {
  const lower = dialect.toLowerCase();
  const sqlDialect = usesBacktickIdentifiers(dialect) ? MySQL : lower.includes("sqlite") ? SQLite : PostgreSQL;
  return sql({ dialect: sqlDialect });
}

function buildThemeExtension(height: string, theme: ThemeMode) {
  return [
    ...(theme === "dark" ? [oneDark] : []),
    EditorView.theme(
      {
        "&": {
          height,
          fontSize: "13px",
          borderRadius: "0.625rem",
          border: "1px solid var(--border-subtle)",
          backgroundColor: "var(--bg-inset)",
          color: "var(--text-primary)",
          overflow: "hidden",
        },
        ".cm-gutters": {
          backgroundColor: "var(--bg-rail)",
          color: "var(--text-muted)",
          borderRight: "1px solid var(--border-subtle)",
        },
        ".cm-activeLineGutter": {
          backgroundColor: "var(--bg-hover)",
        },
        ".cm-activeLine": {
          backgroundColor: "var(--bg-hover)",
        },
        ".cm-scroller": {
          fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
          lineHeight: "1.6",
          overflow: "auto",
        },
      },
      { dark: theme === "dark" }
    ),
  ];
}

export default function SqlEditor({
  value,
  onChange,
  dialect = "postgresql",
  readOnly = false,
  height = "240px",
  theme = "dark",
}: SqlEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const compartmentsRef = useRef({
    dialect: new Compartment(),
    readOnly: new Compartment(),
    theme: new Compartment(),
  });

  const mountedRef = useRef(false);
  useEffect(() => {
    if (!hostRef.current) {
      return;
    }
    const comp = compartmentsRef.current;
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        comp.dialect.of(buildSqlExtension(dialect)),
        comp.readOnly.of(EditorState.readOnly.of(readOnly)),
        comp.theme.of(buildThemeExtension(height, theme)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !mountedRef.current) return;
    view.dispatch({ effects: compartmentsRef.current.dialect.reconfigure(buildSqlExtension(dialect)) });
  }, [dialect]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !mountedRef.current) return;
    view.dispatch({ effects: compartmentsRef.current.readOnly.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !mountedRef.current) return;
    view.dispatch({ effects: compartmentsRef.current.theme.reconfigure(buildThemeExtension(height, theme)) });
  }, [height, theme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const cur = view.state.doc.toString();
    if (cur !== value) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
      });
    }
  }, [value]);

  return <div ref={hostRef} data-testid="sql-codemirror-editor" className="w-full" />;
}
