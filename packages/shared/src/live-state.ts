import type { FileReference, HandoffPacketV1, ThreadLiveState } from './schemas.js'

export function emptyThreadLiveState(): ThreadLiveState {
  return {
    latestHandoffSeq: 0,
    latestConclusion: null,
    activeLocked: [],
    activeOpenAssumptions: [],
    ruledOut: [],
    latestFiles: [],
  }
}

export function reduceThreadLiveState(
  prev: ThreadLiveState,
  { seq, packet, files }: { seq: number; packet: HandoffPacketV1; files: readonly (Omit<FileReference, 'nodeSeq'> & { replacedFileIds?: readonly string[] })[] },
): ThreadLiveState {
  const superseded = new Set(packet.supersedes?.map(item => item.targetSeq))
  const retain = <T extends { sourceSeq: number; supersededBySeq?: number }>(entry: T): T =>
    superseded.has(entry.sourceSeq) && entry.supersededBySeq === undefined
      ? { ...entry, supersededBySeq: seq }
      : { ...entry }
  const latestFiles = new Map(prev.latestFiles.map(file => [file.fileId, { ...file }]))
  for (const { replacedFileIds, ...file } of files) {
    for (const id of replacedFileIds ?? []) latestFiles.delete(id)
    latestFiles.set(file.fileId, { ...file, nodeSeq: seq })
  }

  return {
    latestHandoffSeq: seq,
    latestConclusion: packet.conclusion,
    activeLocked: [...prev.activeLocked.map(retain), ...(packet.locked ?? []).map(text => ({ text, sourceSeq: seq }))],
    activeOpenAssumptions: packet.openAssumptions === undefined
      ? prev.activeOpenAssumptions.filter(item => !superseded.has(item.sourceSeq)).map(item => ({ ...item }))
      : packet.openAssumptions.map(text => ({ text, sourceSeq: seq })),
    ruledOut: [...prev.ruledOut.map(retain), ...(packet.ruledOut ?? []).map(entry => ({ ...entry, sourceSeq: seq }))],
    latestFiles: [...latestFiles.values()],
  }
}
