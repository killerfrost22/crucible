import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { AdkEvent, Feedback, Intake, Ratification } from '../types'
import {
  ApiError,
  createSession,
  deleteDecision,
  existingUserId,
  getSession,
  MEETING_QUIET_LIMIT_MS,
  ratify,
  runBoard,
  saveFeedback,
  userId,
  type SavedSession,
} from './api'
import { boardFromState, initialBoard, nodeName, reduceBoard, type BoardState } from './board'
import { isObject } from './validate'
import { CLIENT_DECISION_MISSING, CLIENT_INCOMPLETE, CLIENT_NETWORK, CLIENT_REPLAY, CLIENT_REPLAY_MISSING, humanizeErrors } from './errors'
import { loadReplay, ReplayMissingError, ReplayPlayer } from './replay'

/** `saved` reopens a decision this browser already made, from its stored state: it never runs the board again. */
export type RunSource = { mode: 'live'; intake: Intake } | { mode: 'replay'; name: string } | { mode: 'saved'; id: string }
export type Transport = 'connecting' | 'streaming' | 'done'
export type RatifyStatus = 'idle' | 'saving' | 'error'

export const REPLAY_SPEEDS = [1, 2, 4] as const
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

export interface BoardRun {
  board: BoardState
  transport: Transport
  speed: ReplaySpeed
  setSpeed: (speed: ReplaySpeed) => void
  skipToEnd: () => void
  paused: boolean
  togglePause: () => void
  ratification: Ratification | null
  ratifyStatus: RatifyStatus
  ratifyError: string | null
  submitRatification: (action: Ratification['action'], note: string) => Promise<void>
  /** This meeting is saved on the server (a live or reopened decision, once its session exists). */
  stored: boolean
  /** Deletes the saved decision for good. Rejects with the server's error. */
  remove: () => Promise<void>
  /** The owner's "Was this useful?" answer on a saved decision. */
  feedback: Feedback | null
  /** Saves it; rejects with a sentence for the owner. */
  submitFeedback: (useful: boolean, note: string) => Promise<void>
}

/** How often a reopened, still-running meeting is fetched again. */
const WATCH_EVERY_MS = 4_000
/** Failed fetches in a row (about two minutes) before the page stops following a meeting and says it can't reach it. */
const MAX_FAILED_FETCHES = 30
/** Model nodes retry a failed call once (RETRY_ONCE in backend/agents/crucible/agent.py), except after these. */
const NOT_RETRIED: Record<string, true> = { NodeTimeoutError: true, ModelCallTimedOut: true, ModelCallRefused: true, AnswerWithheld: true }
const MODEL_NODE = /^(researcher|chairman|.+_r[12])$/

/**
 * Leaving the page doesn't always stop a meeting on the server, so a reopened decision without a verdict may still be
 * running. True when what the server saved shows it can't go on: it never started (the run was refused before the
 * first step), or a failure ended it. That is any failure outside a model node (a step of the workflow, or the
 * meeting's own time limit), one a model node doesn't retry, or a model node's second.
 */
function meetingOver({ state, events }: SavedSession): boolean {
  if (!isObject(state.intake)) return true
  const failed = new Set<string>()
  for (const event of events) {
    if (!event.errorCode && !event.errorMessage) continue
    const node = nodeName(event) ?? ''
    if (!MODEL_NODE.test(node) || Object.hasOwn(NOT_RETRIED, event.errorCode ?? '') || failed.has(node)) return true
    failed.add(node)
  }
  return false
}

// Executor form, not Promise.withResolvers: the site still supports Safari releases before 17.4.
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

function transportError(error: unknown): AdkEvent {
  if (error instanceof ApiError) return { errorCode: error.code ?? `HTTP_${error.status}`, errorMessage: error.detail ?? error.message }
  return { errorCode: CLIENT_NETWORK, errorMessage: error instanceof Error ? error.message : String(error) }
}

/** A saved decision arrives whole; everything else arrives event by event. */
type BoardAction = AdkEvent | { restore: BoardState }
const boardReducer = (state: BoardState, action: BoardAction) => ('restore' in action ? action.restore : reduceBoard(state, action))

function savedRatification(value: unknown): Ratification | null {
  if (!isObject(value) || (value.action !== 'accept' && value.action !== 'override')) return null
  return { action: value.action, note: typeof value.note === 'string' ? value.note : '', at: typeof value.at === 'string' ? value.at : '' }
}

function savedFeedback(value: unknown): Feedback | null {
  if (!isObject(value) || typeof value.useful !== 'boolean') return null
  return { useful: value.useful, note: typeof value.note === 'string' ? value.note : '', at: typeof value.at === 'string' ? value.at : '' }
}

/**
 * Drives one board meeting from any source into the shared reducer.
 * Mount a fresh instance (React `key`) per meeting. `onSession` hears a live meeting's session id as soon as it
 * exists, so the page URL can point at the decision before the board finishes.
 */
export function useBoardRun(source: RunSource, onSession?: (id: string) => void): BoardRun {
  const [board, dispatch] = useReducer(boardReducer, source, (s) =>
    s.mode === 'live' ? { ...initialBoard, intake: s.intake } : initialBoard,
  )
  const onSessionRef = useRef(onSession)
  onSessionRef.current = onSession
  const [transport, setTransport] = useState<Transport>('connecting')
  const [speed, setSpeedState] = useState<ReplaySpeed>(2)
  const [ratification, setRatification] = useState<Ratification | null>(null)
  const [ratifyStatus, setRatifyStatus] = useState<RatifyStatus>('idle')
  const [ratifyError, setRatifyError] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  const player = useRef<ReplayPlayer | null>(null)
  const session = useRef<{ user: string; id: string } | null>(null)
  const [stored, setStored] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const speedRef = useRef(speed)

  useEffect(() => {
    const abort = new AbortController()
    const { signal } = abort

    if (source.mode === 'replay') {
      loadReplay(source.name, signal)
        .then((events) => {
          if (signal.aborted) return
          setTransport('streaming')
          player.current = new ReplayPlayer(events, speedRef.current, dispatch, () => setTransport('done'))
          player.current.start()
        })
        .catch((error: unknown) => {
          if (signal.aborted) return
          dispatch({
            errorCode: error instanceof ReplayMissingError ? CLIENT_REPLAY_MISSING : CLIENT_REPLAY,
            errorMessage: error instanceof Error ? error.message : String(error),
          })
          setTransport('done')
        })
      return () => {
        abort.abort()
        player.current?.stop()
        player.current = null
      }
    }

    if (source.mode === 'saved') {
      const missing: AdkEvent = { errorCode: CLIENT_DECISION_MISSING, errorMessage: `Decision "${source.id}" is not saved in this browser.` }
      // Only the browser that made the decision holds its owner id; anywhere else it is simply not found.
      const user = existingUserId()
      if (!user) {
        dispatch(missing)
        setTransport('done')
        return () => abort.abort()
      }
      /** Shows what the server holds; true once it holds a verdict. */
      const show = ({ state, events }: SavedSession) => {
        let restored = boardFromState(state)
        // A failure no new meeting can get past (Crucible's AI key refused) keeps its notice; after any other, the
        // page offers a new meeting on the same question.
        const failed = events.filter((e) => e.errorCode || e.errorMessage).reduce(reduceBoard, restored)
        if (humanizeErrors(failed.errors)?.kind === 'unavailable') restored = failed
        dispatch({ restore: restored })
        setRatification(savedRatification(state.ratification))
        setFeedback(savedFeedback(state.feedback))
        return restored.verdict !== null
      }
      getSession(user, source.id, signal)
        .then(async (saved) => {
          if (signal.aborted) return
          session.current = { user, id: source.id }
          setStored(true)
          // Unfinished, not ended by a failure, and saved to lately: follow it until the verdict lands, a failure ends
          // it, or it goes quiet. Quiet is judged on this browser's clock from the second fetch on, and only by a fetch
          // that worked: a device that slept or lost its connection never mistakes the gap for silence. A clock running
          // behind the server's can't stretch the first wait past MEETING_QUIET_LIMIT_MS.
          let seen = saved.updatedAt
          let changedAt = Math.min(Date.now(), seen * 1000)
          if (!show(saved) && !meetingOver(saved) && Date.now() - changedAt < MEETING_QUIET_LIMIT_MS) {
            setTransport('streaming')
            for (let failed = 0; ; ) {
              await sleep(WATCH_EVERY_MS, signal)
              let next: SavedSession
              try {
                next = await getSession(user, source.id, signal)
              } catch (error) {
                if (signal.aborted) return
                // Deleted meanwhile (in another tab, say).
                if (error instanceof ApiError && error.status === 404) dispatch(missing)
                // A long outage: say so, rather than guessing how the meeting went.
                else if (++failed >= MAX_FAILED_FETCHES) dispatch(transportError(error))
                else continue
                break
              }
              if (signal.aborted) return
              failed = 0
              if (next.updatedAt !== seen) {
                seen = next.updatedAt
                changedAt = Date.now()
                if (show(next) || meetingOver(next)) break
              } else if (Date.now() - changedAt >= MEETING_QUIET_LIMIT_MS) break
            }
          }
          setTransport('done')
        })
        .catch((error: unknown) => {
          if (signal.aborted) return
          dispatch(error instanceof ApiError && error.status === 404 ? missing : transportError(error))
          setTransport('done')
        })
      return () => abort.abort()
    }

    const intake = source.intake
    void (async () => {
      let sawVerdict = false
      let sawError = false
      try {
        const user = userId()
        const id = await createSession(user, signal)
        // Never start a (quota-spending) run for a meeting that was already torn down.
        if (signal.aborted) return
        session.current = { user, id }
        setStored(true)
        onSessionRef.current?.(id)
        setTransport('streaming')
        for await (const event of runBoard(user, id, intake, signal)) {
          if (signal.aborted) return
          if (event.error || event.errorCode || event.errorMessage) sawError = true
          const output = event.output as { decision?: unknown } | undefined
          if (event.nodeInfo?.path?.includes('chairman') && output?.decision) sawVerdict = true
          dispatch(event)
        }
        if (!sawVerdict && !sawError) {
          dispatch({ errorCode: CLIENT_INCOMPLETE, errorMessage: 'Stream closed before the chairman event.' })
        }
      } catch (error) {
        if (signal.aborted) return
        dispatch(transportError(error))
      } finally {
        if (!signal.aborted) setTransport('done')
      }
    })()
    return () => abort.abort()
    // One meeting per mount: the source is fixed for this instance's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setSpeed = useCallback((next: ReplaySpeed) => {
    speedRef.current = next
    setSpeedState(next)
    player.current?.setSpeed(next)
  }, [])

  const skipToEnd = useCallback(() => {
    player.current?.skipToEnd()
    pausedRef.current = false
    setPaused(false)
  }, [])

  const togglePause = useCallback(() => {
    pausedRef.current = !pausedRef.current
    if (pausedRef.current) player.current?.pause()
    else player.current?.resume()
    setPaused(pausedRef.current)
  }, [])

  const submitRatification = useCallback(
    async (action: Ratification['action'], note: string) => {
      const next: Ratification = { action, note: note.trim(), at: new Date().toISOString() }
      if (source.mode === 'replay') {
        setRatification(next)
        return
      }
      if (!session.current) return
      setRatifyStatus('saving')
      setRatifyError(null)
      try {
        await ratify(session.current.user, session.current.id, next)
        setRatification(next)
        setRatifyStatus('idle')
      } catch (error) {
        setRatifyStatus('error')
        setRatifyError(
          error instanceof ApiError
            ? (error.detail ?? `The server didn't save your decision (error ${error.status}). Try again.`)
            : "We couldn't reach the server to save your decision. Check the connection and try again.",
        )
      }
    },
    [source.mode],
  )

  const remove = useCallback(async () => {
    if (!session.current) return
    await deleteDecision(session.current.user, session.current.id)
    session.current = null
    setStored(false)
  }, [])

  const submitFeedback = useCallback(async (useful: boolean, note: string) => {
    if (!session.current) return
    const next = { useful, note: note.trim() }
    try {
      await saveFeedback(session.current.user, session.current.id, next)
    } catch (error) {
      throw new Error(
        error instanceof ApiError
          ? (error.detail ?? `The server didn't save your answer (error ${error.status}). Try again.`)
          : "We couldn't reach the server to save your answer. Check the connection and try again.",
      )
    }
    setFeedback({ ...next, at: new Date().toISOString() })
  }, [])

  return {
    board,
    transport,
    speed,
    setSpeed,
    skipToEnd,
    paused,
    togglePause,
    ratification,
    ratifyStatus,
    ratifyError,
    submitRatification,
    stored,
    remove,
    feedback,
    submitFeedback,
  }
}
