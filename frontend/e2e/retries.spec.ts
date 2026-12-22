// A model call that fails is retried once by the backend (agent.py), so a failure in the stream doesn't end the meeting.
// Each meeting here is a recording served by the test.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

type Event = Record<string, unknown> & { timestamp?: number; nodeInfo?: { path?: string } }

function recorded(name: string): Event[] {
  const text = readFileSync(join(import.meta.dirname, '..', 'public', 'replays', `${name}.sse`), 'utf8')
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5)) as Event)
}

const failure = (node: string, errorCode: string, errorMessage: string, timestamp: number): Event => ({
  author: node,
  errorCode,
  errorMessage,
  nodeInfo: { path: `crucible@1/${node}@1` },
  timestamp,
})

/** Serves `events` as the recording `name`. */
async function serve(page: Page, name: string, events: Event[]) {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  await page.route(`**/replays/${name}.sse`, (route) => route.fulfill({ contentType: 'text/event-stream', body }))
}

test('a failed call that is being retried does not end the meeting', async ({ page }) => {
  const events = recorded('dental-ai-receptionist')
  const start = events[0].timestamp!
  // After the question, the Researcher's first call fails at once; the rest of the meeting, its retry included, comes
  // an hour later.
  const retried = [
    events[0],
    failure('researcher', 'ServiceUnavailableError', 'litellm.ServiceUnavailableError: 503', start),
    ...events.slice(1).map((e) => ({ ...e, timestamp: e.timestamp! + 3600 })),
  ]
  await serve(page, 'test-retry', retried)
  await page.clock.install()
  await page.goto('/?replay=test-retry')

  const skip = page.getByRole('button', { name: /^Skip( to end)?$/ })
  await expect(skip).toBeEnabled()
  // A second on, the failure has been played: the meeting is still waiting on the board, not stopped.
  await page.clock.runFor(1_000)
  await expect(page.locator('.chair-wait__title')).toHaveText('The Chairman speaks last.')
  await expect(page.locator('.notice')).toHaveCount(0)

  await skip.click()
  await expect(page.locator('.viewbar')).toBeVisible()
})

test('a meeting that stops later blames the call that failed, not one that recovered', async ({ page }) => {
  const events = recorded('dental-ai-receptionist')
  const chairman = events.findIndex((e) => e.nodeInfo?.path?.includes('/chairman@'))
  const end = events[chairman - 1].timestamp!
  const meeting = [
    events[0],
    // A rate limit on the Researcher's first call, then its answer on the retry.
    failure('researcher', 'RateLimitError', 'litellm.RateLimitError: 429 rate limit exceeded per minute', events[0].timestamp!),
    ...events.slice(1, chairman),
    failure('chairman', 'ValidationError', '1 validation error for Verdict', end + 1),
    failure('chairman', 'ValidationError', '1 validation error for Verdict', end + 2),
  ]
  await serve(page, 'test-chair-fails', meeting)
  await page.goto('/?replay=test-chair-fails')
  await page.getByRole('button', { name: /^Skip( to end)?$/ }).click()

  await expect(page.locator('.board__outcome')).toContainText('The Chairman couldn\'t finish.')
  await expect(page.locator('.board__outcome')).not.toContainText('speed limit')
})
