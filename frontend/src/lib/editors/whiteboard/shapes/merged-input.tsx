/** @jsxImportSource react */
/**
 * A text field that other people type into too.
 *
 * A shape's text is shared: while one student types into a step, another
 * can be typing into the same step, and their characters arrive as a new
 * value. A React-controlled input would set the new value and throw the
 * caret to the end -- the next keystroke lands in the wrong place, and is
 * written there. So the field is left uncontrolled, and a value from
 * elsewhere is put in by hand, the caret moved by however much text arrived
 * BEFORE it and left alone for text that arrived after.
 */
import { useLayoutEffect, useRef, type InputHTMLAttributes } from "react";
import { stopEventPropagation } from "tldraw";

import { showText } from "../../../documents/text-fields";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "defaultValue"> & {
  /** The text as the shape holds it now, others' typing included. */
  value: string;
  /** Each keystroke here: the field's new text. */
  onValue: (value: string) => void;
  /** Enter, Escape and the like, after the field has kept them from tldraw. */
  onKey?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
};

/** A text input whose caret stays put when other people's typing arrives (see the top of this file). */
export function MergedInput({ value, onValue, onKey, ...rest }: Props) {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (field.current) showText(field.current, value);
  }, [value]);
  return (
    <input
      ref={field}
      defaultValue={value}
      spellCheck={false}
      onPointerDown={stopEventPropagation}
      onKeyDown={(event) => {
        // The board's shortcuts must not eat what is typed here.
        event.stopPropagation();
        onKey?.(event);
      }}
      onInput={(event) => onValue(event.currentTarget.value)}
      {...rest}
    />
  );
}
