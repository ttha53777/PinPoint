/** Adds two numbers together. */
export function add(a: number, b: number): number {
  return helper(a) + b;
}

function helper(n: number): number {
  return n;
}

export const VERSION = "1.0.0";
