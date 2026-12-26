import { generate } from "@babel/generator";
import { stringLiteral } from "@babel/types";

/** Emit one JavaScript string literal for standalone verification scripts, not HTML. */
export function stringSource(value: string) {
  return generate(stringLiteral(value)).code;
}
