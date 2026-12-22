// How a meeting that the AI service refuses ends. Live meetings here are answered by the test inside the browser, so
// no request leaves it and no meeting starts (the fixture's run_sse check never sees it).
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { API, expect, OWNER, test } from './fixtures'
import { finalState } from './replayState'

// What the backend saves and streams when the provider refuses the Researcher's call: captured from backend/main.py
// run against a fake OpenRouter or Gemini answering as below. Account ids are made up.
const OPENROUTER = (status: number, message: string, error = status === 401 ? 'AuthenticationError' : 'APIError') =>
  `litellm.${error}: ${error}: OpenrouterException - {"error": {"message": "${message}", "code": ${status}}, "user_id": "user_0000000000000000000000"} LiteLLM Retried: 4 times`
const GEMINI = (status: number, label: string, message: string, reason?: string) =>
  `${status} ${label}. {'error': {'code': ${status}, 'message': '${message}', 'status': '${label}'${reason ? `, 'details': [{'@type': 'type.googleapis.com/google.rpc.ErrorInfo', 'reason': '${reason}', 'domain': 'googleapis.com'}]` : ''}}}`

const REFUSED: [string, string, string][] = [
  ['an expired OpenRouter key (401)', 'ModelCallRefused', OPENROUTER(401, 'API key expired. Renew it at https://openrouter.ai/settings/keys')],
  [
    'an expired Gemini key',
    'ModelCallRefused',
    GEMINI(400, 'INVALID_ARGUMENT', 'API key expired. Please renew the API key.', 'API_KEY_INVALID'),
  ],
  [
    'a Gemini key reported as leaked',
    'ModelCallRefused',
    GEMINI(403, 'PERMISSION_DENIED', 'Your API key was reported as leaked. Please use another API key.'),
  ],
  [
    'a Gemini key blocked for this API',
    'ModelCallRefused',
    GEMINI(
      403,
      'PERMISSION_DENIED',
      'Requests to this API generativelanguage.googleapis.com method google.ai.generativelanguage.v1beta.GenerativeService.GenerateContent are blocked.',
      'API_KEY_SERVICE_BLOCKED',
    ),
  ],
  [
    'no Gemini key set',
    'ValueError',
    'No API key was provided. Please pass a valid API key. Learn how to create an API key at https://ai.google.dev/gemini-api/docs/api-key.',
  ],
]
const KEY_LIMIT = OPENROUTER(403, 'Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys')

const failure = (errorCode: string, errorMessage: string) => ({
  errorCode,
  errorMessage,
  author: 'crucible',
  nodeInfo: { path: 'crucible@1/researcher@1' },
})

/** Convenes the board from the first example; the stream holds only the Researcher's failure. */
async function convene(page: Page, errorCode: string, errorMessage: string) {
  const events = [failure(errorCode, errorMessage), { error: `${errorCode}: ${errorMessage}` }]
  // Preflights (OPTIONS) fall through to the fixture.
  await page.route(`${API}/apps/crucible/users/${OWNER}/sessions`, (route) =>
    route.request().method() !== 'POST'
      ? route.fallback()
      : route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { id: randomUUID(), state: {}, events: [] } }),
  )
  await page.route(`${API}/run_sse`, (route) =>
    route.request().method() !== 'POST'
      ? route.fallback()
      : route.fulfill({
          status: 200,
          headers: { 'access-control-allow-origin': '*' },
          contentType: 'text/event-stream',
          body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
        }),
  )
  await page.goto('/')
  const form = page.locator('form.hm-form')
  await form.locator('.hm-examples .hm-chip').first().click()
  await form.getByRole('button', { name: 'Convene the board' }).click()
}

async function expectKeyNotice(page: Page) {
  const notice = page.getByRole('alert')
  await expect(notice.locator('.notice__title')).toHaveText('Crucible’s AI key isn’t working.')
  await expect(notice.locator('.notice__body')).toContainText('fix the key')
  // Asking again, or convening a new meeting, would be refused the same way.
  await expect(page.getByRole('button', { name: /^(Try again|Convene a new meeting on this question)$/ })).toHaveCount(0)
  await expect(notice.getByRole('button', { name: 'Watch a recorded session' })).toHaveClass(/btn--primary/)
}

for (const [what, code, message] of REFUSED) {
  test(`${what} says the key is the problem, and offers no retry`, async ({ page }) => {
    await convene(page, code, message)
    await expectKeyNotice(page)
  })
}

test('a key past its spending limit says the board is out of credit', async ({ page }) => {
  await convene(page, 'ModelCallRefused', KEY_LIMIT)
  const notice = page.getByRole('alert')
  await expect(notice.locator('.notice__title')).toHaveText('The board is out of AI credit.')
  await expect(notice.locator('.notice__body')).not.toContainText(/try the question again/i)
})

test('a reopened meeting whose key was refused still says so', async ({ page, api }) => {
  const id = randomUUID()
  api.sessions.set(id, { intake: finalState('dental-ai-receptionist').intake })
  api.events.set(id, [failure(REFUSED[0][1], REFUSED[0][2])])
  await page.goto(`/?decision=${id}`)
  await expectKeyNotice(page)
})
