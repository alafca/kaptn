// The Changes and Files panes' editor (CodeMirror): a file, or a file beside how it was (its diff,
// in one column or two), editable unless `readOnly`. Only these panes load it (lazily), never the
// window's start nor the phone page. Its colours are kaptn's (main.css, .cm-*, .tok-*).
import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { Annotation, Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { languages } from "@codemirror/language-data";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { useLatest } from "./util";

export type EditorProps = {
  /** The text it starts from (given again, the editor takes it: a reload). */
  doc: string;
  /** How it was, for a diff; none: the file alone. */
  original?: string;
  path: string;
  readOnly: boolean;
  /** Side by side (else one column, with what went shown inline). */
  split: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  /** The lines selected (1-based), for a comment on them. */
  onLines: (from: number, to: number) => void;
};

/** A change of the whole text from outside (the file read again, saved, reloaded): not the user's. */
const loaded = Annotation.define<boolean>();

/** Not to be typed into (still selectable, by keyboard too, for a comment): or to be. */
const lockedTo = (readOnly: boolean): Extension => EditorState.readOnly.of(readOnly);

export function Editor(p: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const locked = useRef(new Compartment());
  const language = useRef(new Compartment());
  const change = useLatest(p.onChange);
  const save = useLatest(p.onSave);
  const lines = useLatest(p.onLines);
  const diffed = p.original !== undefined;

  // Made again for another file, layout or original (its diff); kept as the text changes.
  useEffect(() => {
    const own: Extension[] = [
      basicSetup,
      syntaxHighlighting(classHighlighter),
      language.current.of([]),
      locked.current.of(lockedTo(p.readOnly)),
      EditorView.contentAttributes.of({ "aria-label": p.path }),
      keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (save(), true) }]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !u.transactions.some((t) => t.annotation(loaded))) change(u.state.doc.toString());
        if (u.selectionSet) {
          const s = u.state.selection.main;
          lines(u.state.doc.lineAt(s.from).number, u.state.doc.lineAt(s.to).number);
        }
      }),
    ];
    let made: EditorView;
    let merge: MergeView | undefined;
    if (diffed && p.split) {
      merge = new MergeView({ a: { doc: p.original, extensions: [basicSetup, syntaxHighlighting(classHighlighter), lockedTo(true), EditorView.contentAttributes.of({ "aria-label": `${p.path}, as it was` })] }, b: { doc: p.doc, extensions: own }, parent: host.current! });
      made = merge.b;
    } else {
      made = new EditorView({ doc: p.doc, extensions: diffed ? [own, unifiedMergeView({ original: p.original!, mergeControls: false })] : own, parent: host.current! });
    }
    view.current = made;
    void LanguageDescription.matchFilename(languages, p.path)
      ?.load()
      .then((l) => made.dispatch({ effects: language.current.reconfigure(l) }))
      .catch(() => {}); // plain text, then
    return () => (merge ? merge.destroy() : made.destroy());
    // The text and the lock follow below, without making it again.
  }, [p.path, p.split, diffed, p.original]);

  useEffect(() => void view.current?.dispatch({ effects: locked.current.reconfigure(lockedTo(p.readOnly)) }), [p.readOnly]);
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== p.doc) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: p.doc }, annotations: [loaded.of(true), Transaction.addToHistory.of(false)] });
  }, [p.doc]);

  return <div ref={host} className="editor" />;
}
