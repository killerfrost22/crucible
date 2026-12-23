// Saved decisions reopen from the API's stored state and never run the board again (the fixture fails any test that
// posts to /run_sse).
import { randomUUID } from 'node:crypto'
import { expectNoOverflow } from './checks'
import type { Page } from '@playwright/test'
import { expect, OWNER, test, type ApiMock } from './fixtures'
import { finalState } from './replayState'

declare global {
  interface Window {
    /** Each stage the crucible showed, in order, recorded by the test. */
    forgeStages: string[]
  }
}

test('an unknown decision shows "Decision not found"', async ({ page, api }) => {
  const id = randomUUID()
  await page.goto(`/?decision=${id}`)
  await expect(page.getByText('Decision not found')).toBeVisible()
  expect(api.requests).toContain(`GET /apps/crucible/users/${OWNER}/sessions/${id}`)
  await expectNoOverflow(page)
})

test('a saved decision reopens with its signed call', async ({ page, api }) => {
  const id = randomUUID()
  api.sessions.set(id, {
    ...finalState('dental-ai-receptionist'),
    ratification: { action: 'accept', note: '', at: '2026-11-10T12:00:00.000Z' },
  })

  for (const visit of ['open', 'reload']) {
    if (visit === 'open') await page.goto(`/?decision=${id}`)
    else await page.reload()
    const main = page.locator('main#board-main')
    await expect(page.locator('.viewbar')).toBeVisible()
    await expect(main).toHaveAttribute('data-view', 'brief')
    await expect(page.getByRole('button', { name: 'Decision brief' })).toHaveAttribute('aria-pressed', 'true')
    const call = page.locator('#your-call')
    await expect(call.locator('.hallmark-mark--owner')).toHaveText(/accepted/i)
    await expect(call).toContainText('Not cleared to proceed yet')
    expect(new URL(page.url()).search).toBe(`?decision=${id}`)
  }
  expect(api.requests.filter((r) => r.includes(`/sessions/${id}`))).toEqual(Array(2).fill(`GET /apps/crucible/users/${OWNER}/sessions/${id}`))
})

// The crucible pours the verdict into the mold. A reopened decision arrives already decided; it must still pour, not
// appear mid-pour with the vessel already tipped.
test('a reopened decision plays the pour', async ({ page, api }) => {
  const id = randomUUID()
  api.sessions.set(id, finalState('dental-ai-receptionist'))
  await page.addInitScript(() => {
    const stages: string[] = []
    window.forgeStages = stages
    new MutationObserver(() => {
      const stage = document.querySelector('.forge')?.getAttribute('data-stage')
      if (stage && stage !== stages.at(-1)) stages.push(stage)
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-stage'] })
  })
  await page.goto(`/?decision=${id}`)
  const stages = () => page.evaluate(() => window.forgeStages)
  await expect.poll(stages).toContain('cast')
  const seen = await stages()
  expect(seen.indexOf('pour'), `stages ${seen.join(' → ')}`).toBeGreaterThan(0)
})

// Reloading mid-meeting reopens the decision while the server may still be running it (leaving doesn't always stop it).
test.describe('a meeting reopened before the Chairman spoke', () => {
  const NOW = Date.UTC(2026, 11, 1, 12)
  /** Saved through the rebuttals: everything but the verdict. */
  const { verdict: _verdict, ...unfinished } = finalState('dental-ai-receptionist')

  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: NOW })
  })

  test('follows the meeting to its verdict while the board keeps saving', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 20)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')
    await expect(page.locator('.chair-wait__body')).toContainText('hadn’t finished')
    await expect(page.getByRole('button', { name: 'Convene a new meeting on this question' })).toHaveCount(0)

    api.sessions.set(id, finalState('dental-ai-receptionist'))
    api.savedAt.set(id, NOW / 1000 + 10)
    await page.clock.fastForward(5_000)
    await expect(page.locator('.viewbar')).toBeVisible()
    await expect(page.locator('.replay__badge--saved')).toBeVisible()
  })

  test('says it stopped once the board has saved nothing for a while', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 20)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')

    await page.clock.fastForward(260_000)
    await expectStopped(page)
    // It stops fetching too.
    const fetched = api.requests.length
    await page.clock.fastForward(10_000)
    expect(api.requests).toHaveLength(fetched)
  })

  // The backend retries a failed model call once (agent.py): a node's second failure, or one it never retries, ends it.
  for (const [what, failures] of [
    ['the Chairman failed twice', [failure('chairman', 'ValidationError'), failure('chairman', 'ValidationError')]],
    ['a call timed out', [failure('chairman', 'ModelCallTimedOut')]],
    ['the meeting ran out of time', [{ ...failure('chairman', 'NodeTimeoutError'), nodeInfo: { path: 'crucible@1' } }]],
  ] as const) {
    test(`says it stopped at once when ${what}`, async ({ page, api }) => {
      const id = randomUUID()
      api.sessions.set(id, unfinished)
      api.savedAt.set(id, NOW / 1000 - 5)
      api.events.set(id, [...failures])
      await page.goto(`/?decision=${id}`)
      await expectStopped(page)
      await page.clock.fastForward(10_000)
      expect(api.requests.filter((r) => r.includes(`/sessions/${id}`))).toHaveLength(1)
    })
  }

  test('keeps following a meeting whose first failure is being retried', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 5)
    api.events.set(id, [failure('chairman', 'ValidationError')])
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')
  })

  test('says it stopped at once when the board never started', async ({ page, api }) => {
    const id = randomUUID()
    // The run was refused (busy, rate-limited) before its first step: the session holds nothing.
    api.sessions.set(id, {})
    api.savedAt.set(id, NOW / 1000 - 2)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('main#board-main')).toHaveAttribute('data-empty', 'true')
    await expect(page.locator('.replay__badge--saved')).toBeVisible()
    await page.clock.fastForward(10_000)
    expect(api.requests.filter((r) => r.includes(`/sessions/${id}`))).toHaveLength(1)
  })

  test('a device that slept or went offline keeps following the meeting', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 20)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')

    // Ten minutes asleep, and the first fetch after waking fails.
    api.offline = true
    await fetchAfter(page, api, 600_000)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')

    // Meanwhile the board finished.
    api.offline = false
    api.sessions.set(id, finalState('dental-ai-receptionist'))
    api.savedAt.set(id, NOW / 1000 + 300)
    await page.clock.fastForward(5_000)
    await expect(page.locator('.viewbar')).toBeVisible()
  })

  test('says it can’t reach the server after a long outage', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 20)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')

    api.offline = true
    for (let i = 0; i < 29; i++) await fetchAfter(page, api, 5_000)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')
    await fetchAfter(page, api, 5_000)
    await expect(page.locator('.notice__title')).toHaveText("We can't reach the board right now.")
    await expect(page.getByRole('button', { name: 'Convene a new meeting on this question' })).toHaveCount(0)
  })

  test('shows "Decision not found" once it is deleted', async ({ page, api }) => {
    const id = randomUUID()
    api.sessions.set(id, unfinished)
    api.savedAt.set(id, NOW / 1000 - 20)
    await page.goto(`/?decision=${id}`)
    await expect(page.locator('.replay__badge--live')).toHaveText('Checking')
    api.sessions.delete(id)
    await page.clock.fastForward(5_000)
    await expect(page.getByText('Decision not found')).toBeVisible()
  })

  test('the home page doesn’t call a meeting that may still be running "Stopped"', async ({ page, api }) => {
    const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
    const summary = { headline: null, signed: null, decision: null, finished: false }
    api.decisions = [
      { ...summary, id: randomUUID(), updated_at: at(30), question: 'Running?' },
      { ...summary, id: randomUUID(), updated_at: at(3600), question: 'Long gone?' },
    ]
    await page.goto('/')
    const items = page.locator('.hm-mine__item')
    await expect(items.nth(0)).toContainText('Unfinished')
    await expect(items.nth(0)).toContainText('May still be meeting')
    await expect(items.nth(1)).toContainText('Stopped')
    await expect(items.nth(1)).toContainText('No recommendation')
  })
})

function failure(node: string, errorCode: string): Record<string, unknown> {
  return { author: node, errorCode, errorMessage: `${errorCode} in ${node}`, nodeInfo: { path: `crucible@1/${node}@1` } }
}

async function expectStopped(page: Page) {
  await expect(page.locator('.chair-wait__body')).toContainText('This meeting stopped before the Chairman spoke.')
  await expect(page.getByRole('button', { name: 'Convene a new meeting on this question' })).toBeVisible()
  await expect(page.locator('.replay__badge--saved')).toBeVisible()
}

/**
 * Moves the page's clock on by `ms`, then a second at a time until the next session fetch goes out: after a failed
 * fetch, the page arms its next wait a moment later, in real time.
 */
async function fetchAfter(page: Page, api: ApiMock, ms: number) {
  const before = api.requests.length
  await page.clock.fastForward(ms)
  await expect
    .poll(async () => {
      if (api.requests.length === before) await page.clock.fastForward(1_000)
      return api.requests.length
    })
    .toBeGreaterThan(before)
}
