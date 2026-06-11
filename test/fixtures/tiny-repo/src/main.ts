import { add } from "@/util";
import { Greeter } from "./klass";
import { emit } from "./events";

export function run(): number {
  emit("user.created", { id: 1 });
  new Greeter().greet();
  return add(1, 2);
}
