import type { ConductorReceipt } from '@ast/conductor'
import { hasDeliverable, RunReceiptViewSchema, type RunView } from '@ast/contracts/service'
import { ServiceFault } from '../host/owner.js'

export function projectReceipt(run: RunView, expectedId: string | undefined, receipt: ConductorReceipt | null) {
  if (!receipt || receipt.run_id !== run.runId || receipt.receipt_id !== expectedId ||
      receipt.status !== run.receiptStatus || run.status === 'running' || run.status === 'interrupted' ||
      (receipt.cancelled === true) !== (run.status === 'cancelled')) {
    throw new ServiceFault('AST_RECEIPT_UNAVAILABLE', 409)
  }
  // Artifact labels, paths, evidence and tool payloads can all contain private user input.
  return RunReceiptViewSchema.parse({
    runId: run.runId, chatId: run.chatId, agent: run.agent, modelLabel: run.modelLabel,
    startedAt: run.startedAt, finishedAt: receipt.completed_at ?? null,
    status: run.status, receiptStatus: receipt.status, artifactCount: receipt.artifacts.length,
    hasBody: hasDeliverable(run),
  })
}
