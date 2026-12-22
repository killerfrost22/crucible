// Each recorded meeting, skipped to its verdict, at every width in both themes.
import { expectNoAxeViolations, expectNoClippedText, expectNoOverflow, settle } from './checks'
import { countRequests, expect, test, THEMES, VIEWPORTS } from './fixtures'
import { REPLAYS } from './replayState'

declare global {
  interface Window {
    /** Layout shift summed by the test's PerformanceObserver. */
    layoutShift: number
  }
}

/** axe is the slow check: a phone and a desktop width cover both layouts of the brief. */
const AXE_WIDTHS = new Set([375, 1440])

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test.describe(`${viewport.width}px ${theme}`, () => {
      test.use({ viewport, theme })

      for (const name of REPLAYS) {
        test(`replay ${name}`, async ({ page }) => {
          const fetches = countRequests(page, (path) => path === `/replays/${name}.sse`)
          await page.goto(`/?replay=${name}`)
          const skip = page.getByRole('button', { name: /^Skip( to end)?$/ })
          await expect(skip).toBeEnabled()
          await skip.click()

          const main = page.locator('main#board-main')
          await expect(page.locator('.viewbar')).toBeVisible()
          await expect(main).toHaveAttribute('data-view', 'brief')
          await expect(page.locator('#brief-recommendation')).toBeVisible()
          await settle(page)
          await expectNoOverflow(page)
          await expectNoClippedText(page, '.frame')
          await expectNoClippedText(page, '.brief-view')
          await expectNoClippedText(page, '.compare__opt')
          if (AXE_WIDTHS.has(viewport.width)) await expectNoAxeViolations(page)

          // G1: a standings link jumps to that seat's card in the transcript and keeps the verdict; nothing reloads.
          // Phones show no standings (board.css), so there the switch to the transcript is checked on its own.
          const standing = page.locator('.standings a').first()
          const phone = viewport.width < 768
          if (phone || !(await standing.isVisible())) await page.getByRole('button', { name: 'Meeting transcript' }).click()
          let target = '#board-seats'
          if (phone) {
            await expect(standing).toBeHidden()
          } else {
            target = (await standing.getAttribute('href')) ?? ''
            expect(target).toMatch(/^#seat-card-/)
            await standing.click()
            await expect(page).toHaveURL(new RegExp(`${target}$`))
          }
          await expect(main).toHaveAttribute('data-view', 'transcript')
          await expect(main).toHaveAttribute('data-finished', 'true')
          await expect(page.locator(target)).toBeVisible()
          await expect(page.locator('.board__outcome .verdict')).toBeVisible()
          await expect(page.locator('.viewbar')).toBeVisible()
          expect(new URL(page.url()).search).toBe(`?replay=${name}`)
          expect(fetches.count(), 'the recording was fetched again').toBe(1)
          await expectNoOverflow(page)
        })
      }
    })
  }
}

// Before the recording arrives there is nothing to skip or pause: the buttons would do nothing.
test('Skip and Pause wait for the recording to load', async ({ page }) => {
  let release = () => {}
  const arrived = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/replays/dental-ai-receptionist.sse', async (route) => {
    await arrived
    await route.continue()
  })
  await page.goto('/?replay=dental-ai-receptionist')

  const skip = page.getByRole('button', { name: /^Skip( to end)?$/ })
  const pause = page.getByRole('button', { name: 'Pause the recording' })
  await expect(page.locator('.replay')).toBeVisible()
  await expect(skip).toBeDisabled()
  await expect(pause).toBeDisabled()

  release()
  await expect(skip).toBeEnabled()
  await expect(pause).toBeEnabled()
  await skip.click()
  await expect(page.locator('.viewbar')).toBeVisible()
})

// On a phone the question card grows from one line to most of the screen when the recording arrives. Nothing drawn
// before it may be pushed down the page by that: the visitor would see the page jump.
test.describe('375px', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('the page does not jump when the recording arrives', async ({ page }) => {
    let release = () => {}
    const arrived = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/replays/dental-ai-receptionist.sse', async (route) => {
      await arrived
      await route.continue()
    })
    await page.addInitScript(() => {
      window.layoutShift = 0
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if ('value' in entry && typeof entry.value === 'number' && !('hadRecentInput' in entry && entry.hadRecentInput)) {
            window.layoutShift += entry.value
          }
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto('/?replay=dental-ai-receptionist')
    await expect(page.locator('.question__pending')).toBeVisible()

    release()
    await expect(page.locator('#question-title')).toBeVisible()
    await expect(page.locator('.board__forge')).toBeVisible()
    // A shift is reported after the frame that made it.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await page.evaluate(() => window.layoutShift)).toBeLessThan(0.01)
  })
})

test('a recording that can’t be loaded doesn’t keep saying it is loading', async ({ page }) => {
  await page.route('**/replays/dental-ai-receptionist.sse', (route) => route.fulfill({ status: 500, contentType: 'text/plain', body: '' }))
  await page.goto('/?replay=dental-ai-receptionist')
  await expect(page.getByRole('alert')).toContainText("That recorded session couldn't be opened.")
  await expect(page.getByText('Loading your question…')).toHaveCount(0)
})

test('an unknown recording shows "Recording not found"', async ({ page }) => {
  await page.goto('/?replay=nope')
  await expect(page.getByText('Recording not found')).toBeVisible()
  await expectNoOverflow(page)
})
