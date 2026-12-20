import { Button } from "./Button";
import Card from "./Card";
import { Greeter } from "./klass";
import type { Action } from "./events";
import { add } from "@/util";

export interface PageProps {
  action: Action;
  greeter: Greeter;
}

export function Page(props: PageProps) {
  const nums = [1, 2].map(double);
  return (
    <div>
      <Card />
      <Button label={String(add(nums[0]!, 1))} onClick={handleClick} />
      <Button label={props.action} />
    </div>
  );
}

function double(n: number): number {
  return n * 2;
}

function handleClick(): void {}
