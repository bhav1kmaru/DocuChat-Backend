import type { Request, Response } from 'express';
import { parse } from '../../shared/http/validate.js';
import { toCitationDto, toConversationDto, toMessageDto } from './chat.mapper.js';
import { ConversationParams, CreateConversationBody, ListQuery, SendMessageBody } from './chat.schemas.js';
import type { ChatService } from './chat.service.js';
import { startEventStream, wantsEventStream } from './sse.js';

export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly heartbeatMs = 15_000,
  ) {}

  create = async (req: Request, res: Response) => {
    const body = parse(CreateConversationBody, req.body ?? {});
    const conversation = await this.chat.createConversation(req.user!.id, body.title);
    res.status(201).json({ conversation: toConversationDto(conversation) });
  };

  list = async (req: Request, res: Response) => {
    const { items, nextCursor } = await this.chat.listConversations(
      req.user!.id,
      parse(ListQuery, req.query),
    );
    res.json({ items: items.map(toConversationDto), nextCursor });
  };

  get = async (req: Request, res: Response) => {
    const { conversationId } = parse(ConversationParams, req.params);
    res.json({
      conversation: toConversationDto(await this.chat.getConversation(req.user!.id, conversationId)),
    });
  };

  remove = async (req: Request, res: Response) => {
    const { conversationId } = parse(ConversationParams, req.params);
    await this.chat.deleteConversation(req.user!.id, conversationId);
    res.status(204).end();
  };

  listMessages = async (req: Request, res: Response) => {
    const { conversationId } = parse(ConversationParams, req.params);
    const { items, nextCursor } = await this.chat.listMessages(
      req.user!.id,
      conversationId,
      parse(ListQuery, req.query),
    );
    res.json({ items: items.map(toMessageDto), nextCursor });
  };

  /**
   * SSE when the client sends `Accept: text/event-stream`, otherwise one JSON response.
   * Request errors (400/404/409) happen in beginMessage, before the stream is opened, so they are
   * ordinary JSON errors in both modes. Later failures become a terminal `error` event (written by
   * the error handler once headers are sent).
   */
  send = async (req: Request, res: Response) => {
    const { conversationId } = parse(ConversationParams, req.params);
    const body = parse(SendMessageBody, req.body ?? {});
    const pending = await this.chat.beginMessage(req.user!.id, conversationId, body);

    const disconnect = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) disconnect.abort();
    });

    if (!wantsEventStream(req)) {
      const assistant = await this.chat.generate(pending, () => undefined, disconnect.signal);
      if (assistant.status === 'cancelled') return; // nobody is listening
      res.json({ userMessage: toMessageDto(pending.userMessage), assistantMessage: toMessageDto(assistant) });
      return;
    }

    const stream = startEventStream(res, this.heartbeatMs);
    try {
      stream.send('meta', {
        conversationId,
        userMessageId: pending.userMessage.id,
        assistantMessageId: pending.assistantMessage.id,
      });
      const assistant = await this.chat.generate(
        pending,
        (text) => stream.send('delta', { text }),
        disconnect.signal,
      );
      if (assistant.status === 'cancelled') return;
      stream.send('citations', { citations: assistant.citations.map(toCitationDto) });
      // `content` is authoritative: it replaces the streamed text (invalid markers removed, or an
      // abstention in place of an ungrounded answer).
      stream.send('done', {
        messageId: assistant.id,
        status: assistant.status,
        content: assistant.content,
        abstainReason: assistant.abstainReason,
      });
      stream.end();
    } finally {
      stream.stop();
    }
  };
}
