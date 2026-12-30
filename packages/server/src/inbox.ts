import { randomUUID } from 'node:crypto'
import type { AppendNodeV2, V2InboxResponse } from '@local/agent-relay-shared'
import type { RelayDatabase } from './database.js'
import { audit } from './audit.js'
import { authorizeThread, requireThreadAuthz } from './authz.js'
import { ApiError, forbidden, notFound } from './http.js'

function active(db: RelayDatabase, user: string) {
  return !!db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL').get(user)
}

export function eligible(db: RelayDatabase, user: string, thread: string) {
  const auth = authorizeThread(db, user, thread)
  return auth?.capabilities.canReply && auth.status !== 'archived' && active(db, user)
}

export function applyRequests(db: RelayDatabase, actorId: string, thread: string, seq: number, input: AppendNodeV2, at: string) {
  const seen = new Set<string>()
  if (input.kind === 'handoff') for (const { askIndex, userIds } of input.requestTargets ?? []) {
    const ask = input.packet.ask?.[askIndex]
    if (!ask) throw new ApiError(400, 'invalid', 'Unknown ask index')
    for (const user of userIds) {
      const key = askIndex + ':' + user
      if (seen.has(key)) continue
      seen.add(key)
      if (!eligible(db, user, thread)) throw forbidden('Recipient cannot reply')
      db.prepare(`INSERT INTO request_targets
        (id,thread_id,node_seq,ask_index,requester_id,user_id,prompt_text,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run('rqt_' + randomUUID(), thread, seq, askIndex, actorId, user, ask.text, at, at)
    }
  }
  if (!input.resolveTargetIds?.length) return
  if (!eligible(db, actorId, thread)) throw forbidden('Cannot reply')
  for (const id of new Set(input.resolveTargetIds)) {
    if (!db.prepare('SELECT 1 FROM request_targets WHERE id=? AND thread_id=? AND user_id=?').get(id,thread,actorId)) throw notFound()
    if (db.prepare(`UPDATE request_targets SET status='responded',reply_node_seq=?,resolved_at=?,updated_at=?
      WHERE id=? AND status='open'`).run(seq,at,at,id).changes !== 1)
      throw new ApiError(409,'request_already_settled','Request already settled')
    audit(db,{ actorId, action:'request.responded', objectType:'thread', objectId:thread, metadata:{ id, seq } })
  }
}

export function prepareWithdrawal(db: RelayDatabase, actorId: string, thread: string, seq: number, index: number) {
  if (!active(db,actorId)) throw forbidden('Inactive user')
  const auth = requireThreadAuthz(db,actorId,thread)
  const args = [thread,seq,index]
  const where = 'thread_id=? AND node_seq=? AND ask_index=?'
  const owner = db.prepare('SELECT requester_id FROM request_targets WHERE '+where).pluck().get(...args)
  if (!owner) throw notFound()
  if (owner !== actorId && !auth.isOwner && !auth.isAllMountsAdmin) throw forbidden('Cannot withdraw')
  return () => {
    const at = new Date().toISOString()
    const withdrawnCount = db.prepare(`UPDATE request_targets SET status='withdrawn',resolved_at=?,updated_at=?
      WHERE status='open' AND ${where}`).run(at,at,...args).changes
    if (withdrawnCount) audit(db,{ actorId, action:'request.withdrawn', objectType:'thread', objectId:thread, metadata:{ seq,index,withdrawnCount } })
    return { withdrawnCount }
  }
}

type Item = V2InboxResponse['items'][number]
type Row = Omit<Item,'targets'> & Item['targets'][number] & { requesterId: string }

export function inbox(db: RelayDatabase, actor: string, tab: 'waiting'|'sent', limit: number, thread?: string): V2InboxResponse {
  if (!active(db,actor)) throw forbidden('Inactive user')
  const rows = db.prepare<unknown[],Row>(`SELECT r.id,r.user_id userId,u.display_name displayName,r.status,
    r.reply_node_seq replyNodeSeq,r.resolved_at resolvedAt,r.thread_id threadId,t.title threadTitle,
    json_extract(t.live_state_json,'$.latestHandoffSeq') latestHandoffSeq,r.node_seq nodeSeq,r.ask_index askIndex,
    r.requester_id requesterId,a.display_name requesterName,r.prompt_text promptText
    FROM request_targets r JOIN threads t ON t.id=r.thread_id JOIN users u ON u.id=r.user_id JOIN users a ON a.id=r.requester_id
    WHERE (r.user_id=? AND r.status='open' OR r.requester_id=?) AND (? IS NULL OR r.thread_id=?)
    ORDER BY r.created_at DESC,r.node_seq DESC,r.ask_index,r.rowid`).all(actor,thread ? null : actor,thread ?? null,thread ?? null)
  const groups = new Map<string,Item>()
  const pending = new Set<string>()
  let waitingCount = 0
  for (const { id,userId,displayName,status,replyNodeSeq,resolvedAt,requesterId,...item } of rows) {
    const key = JSON.stringify([item.threadId,item.nodeSeq,item.askIndex])
    const waiting = userId === actor && status === 'open' && eligible(db,actor,item.threadId)
    if (waiting) waitingCount++
    if (requesterId === actor && status === 'open') pending.add(key)
    if (tab === 'waiting' ? !waiting : requesterId !== actor) continue
    if (!groups.has(key) && groups.size < limit) groups.set(key,{ ...item,targets:[] })
    groups.get(key)?.targets.push({ id,userId,displayName,replyNodeSeq,resolvedAt,
      status: status === 'open' && !eligible(db,userId,item.threadId) ? 'blocked' : status })
  }
  return { waitingCount,sentOpenCount:pending.size,items:[...groups.values()] }
}
