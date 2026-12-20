import { chromium } from "playwright";

export async function shoot(): Promise<void> {
  const browser = await chromium.launch();
  await browser.close();
}
