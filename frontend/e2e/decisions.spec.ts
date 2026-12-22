// Saved decisions reopen from the API's stored state and never run the board again (the fixture fails any test that
// posts to /run_sse).
import { randomUUID } from 'node:crypto'
import { expectNoOverflow } from './checks'
import { expect, OWNER, test } from './fixtures'
import { finalState } from './replayState'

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

    await page.clock.fastForward(150_000)
    await expect(page.locator('.chair-wait__body')).toContainText('This meeting stopped before the Chairman spoke.')
    await expect(page.getByRole('button', { name: 'Convene a new meeting on this question' })).toBeVisible()
    await expect(page.locator('.replay__badge--saved')).toBeVisible()
    // It stops fetching too.
    const fetched = api.requests.length
    await page.clock.fastForward(10_000)
    expect(api.requests).toHaveLength(fetched)
  })
})
