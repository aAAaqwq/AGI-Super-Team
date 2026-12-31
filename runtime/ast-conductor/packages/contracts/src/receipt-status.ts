import { z } from 'zod/v4'

export const ReceiptStatusSchema = z.enum(['verified', 'pending', 'failed'])
