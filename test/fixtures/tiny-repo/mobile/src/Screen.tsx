import { useTheme } from "~/theme";
import { add } from "../../src/util";

export function Screen() {
  const theme = useTheme();
  return <view>{theme.color}{add(1, 2)}</view>;
}
