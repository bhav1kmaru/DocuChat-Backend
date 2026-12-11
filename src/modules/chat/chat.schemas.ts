import { z } from 'zod';
import { PaginationQuery } from '../../shared/http/pagination.js';

export const ConversationParams = z.object({ conversationId: z.uuid() });

export const CreateConversationBody = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});

export const ListQuery = PaginationQuery;

/** Unknown fields (e.g. a client-supplied userId) are stripped: identity only comes from the token. */
export const SendMessageBody = z.object({
  content: z.string().trim().min(1).max(4000),
  documentIds: z.array(z.uuid()).max(20).optional(),
});
