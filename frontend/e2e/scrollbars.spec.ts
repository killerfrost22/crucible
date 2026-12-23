// Windows-style (classic) scrollbars take 15px of the window once the page grows past it. Headless Chromium hides
// scrollbars unless told otherwise, so this file runs in its own browser that shows them.
import { expect, test } from './fixtures'

test.use({ viewport: { width: 1440, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } })

test('the header stays put when the meeting grows past the window', async ({ page }) => {
  let release = () => {}
  const arrived = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/replays/dental-ai-receptionist.sse', async (route) => {
    await arrived
    await route.continue()
  })
  await page.goto('/?replay=dental-ai-receptionist')
  // A styled scrollbar is a classic one in Chromium, on any OS.
  await page.addStyleTag({ content: '::-webkit-scrollbar { width: 15px; background: #888; }' })
  const controls = page.locator('.replay')
  await expect(page.locator('.question__pending')).toBeVisible()
  const before = await controls.boundingBox()

  release()
  await expect(page.locator('.board__forge')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollHeight > innerHeight), 'the page scrolls').toBe(true)
  expect((await controls.boundingBox())?.x).toBe(before?.x)
})
