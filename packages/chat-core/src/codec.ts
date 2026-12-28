import {
  create,
  fromBinary,
  toBinary,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import type {
  ChatChannelMetadata,
  ChatMessageMetadata,
  MessageAttachment,
} from "@chathouse/shared";
import { parseSnowflake } from "@chathouse/shared/internal";
import {
  AttachmentKind as ProtoAttachmentKind,
  ChannelEventExclusionsSchema,
  ChannelType as ProtoChannelType,
  ClientFrameSchema,
  PresenceEvent_Action,
  ServerFrameSchema,
  type ChannelMember as ProtoChannelMember,
  type ClientFrame,
  type ConversationItem as ProtoConversationItem,
  type MessageAttachment as ProtoMessageAttachment,
  type MessageItem as ProtoMessageItem,
  type ServerFrame,
} from "./proto/realtime_pb";
import {
  computeConversationDisplayTitle,
  type RawMessageRecord,
} from "./store";
import type {
  ChannelEventExclusions,
  ChannelMember,
  ChannelType,
  InternalConversation,
  LastMessagePreview,
} from "./types";

export type ClientFramePayloadInit = NonNullable<
  MessageInitShape<typeof ClientFrameSchema>["payload"]
>;

export function encodeClientFrame(
  clientSeq: number,
  payload: ClientFramePayloadInit,
): Uint8Array {
  const frame = create(ClientFrameSchema, {
    clientSeq,
    payload,
  });
  return toBinary(ClientFrameSchema, frame);
}

export function encodeRawClientFrame(frame: ClientFrame): Uint8Array {
  return toBinary(ClientFrameSchema, frame);
}

export function decodeServerFrame(bytes: Uint8Array): ServerFrame {
  return fromBinary(ServerFrameSchema, bytes);
}

export function toProtoExclusions(exclusions?: ChannelEventExclusions) {
  if (!exclusions) return undefined;
  return create(ChannelEventExclusionsSchema, {
    typing: Boolean(exclusions.typing),
    presence: Boolean(exclusions.presence),
    readReceipts: Boolean(exclusions.readReceipts),
    deliveryReceipts: Boolean(exclusions.deliveryReceipts),
    reactions: Boolean(exclusions.reactions),
    channelActivity: Boolean(exclusions.channelActivity),
  });
}

export function toBigIntId(id: string): bigint {
  return parseSnowflake(id);
}

export function fromBigIntId(id: bigint): string {
  return id.toString();
}

export function fromOptionalBigIntId(id: bigint | undefined): string | null {
  return id !== undefined && id > 0n ? id.toString() : null;
}

export function fromProtoChannelType(
  channelType: ProtoChannelType,
): ChannelType {
  switch (channelType) {
    case ProtoChannelType.DM:
      return "dm";
    case ProtoChannelType.GROUP:
      return "group";
    case ProtoChannelType.SELF:
      return "self";
    default:
      return "group";
  }
}

export function fromProtoAttachment(
  att: ProtoMessageAttachment,
): MessageAttachment {
  const kind =
    att.kind === ProtoAttachmentKind.IMAGE
      ? "image"
      : att.kind === ProtoAttachmentKind.VOICE
        ? "voice"
        : "file";

  const base: MessageAttachment = {
    objectKey: att.objectKey,
    filename: att.filename,
    contentType: att.contentType,
    sizeBytes: Number(att.sizeBytes),
    kind,
  };

  if (att.mediaMetadata.case === "image") {
    base.imageMetadata = {
      width: att.mediaMetadata.value.width,
      height: att.mediaMetadata.value.height,
      ...(att.mediaMetadata.value.blurhash
        ? { blurhash: att.mediaMetadata.value.blurhash }
        : {}),
    };
  } else if (att.mediaMetadata.case === "voice") {
    base.voiceMetadata = {
      durationMs: att.mediaMetadata.value.durationMs,
      waveform: [...att.mediaMetadata.value.waveform],
    };
  }

  return base;
}

export function fromProtoMessage(item: ProtoMessageItem): RawMessageRecord {
  const forwardedFrom =
    item.forwardedChannelId !== undefined &&
    item.forwardedMessageId !== undefined
      ? {
          channelId: item.forwardedChannelId.toString(),
          messageId: item.forwardedMessageId.toString(),
        }
      : null;

  return {
    id: item.messageId.toString(),
    channelId: item.channelId.toString(),
    senderId: item.senderId,
    content: item.content,
    createdAt: Number(item.timestamp),
    editedAt: item.editedAt !== undefined ? Number(item.editedAt) : null,
    deletedAt: item.deletedAt !== undefined ? Number(item.deletedAt) : null,
    attachments: item.attachments.map(fromProtoAttachment),
    metadata: { ...item.metadata } as ChatMessageMetadata,
    replyToId: fromOptionalBigIntId(item.replyToMessageId),
    forwardedFrom,
  };
}

export function fromProtoMember(member: ProtoChannelMember): ChannelMember {
  return {
    userId: member.userId,
    displayName: member.displayName ?? null,
    avatarUrl: member.avatarUrl ?? null,
    joinedAt: Number(member.joinedAt),
    isOnline: member.isOnline,
    lastReceivedMessageId: fromOptionalBigIntId(member.lastReceivedMessageId),
    lastReadMessageId: fromOptionalBigIntId(member.lastReadMessageId),
  };
}

export function fromProtoConversation(
  item: ProtoConversationItem,
  source: "hydrated" | "live" | "reconciled" = "hydrated",
): InternalConversation {
  const channelId = item.channelId.toString();
  const channelType = fromProtoChannelType(item.channelType);
  const otherUser = item.otherUser ? fromProtoMember(item.otherUser) : null;
  const name = item.name ?? null;

  let lastMessage: LastMessagePreview | null = null;
  if (item.lastMessage) {
    const lm = item.lastMessage;
    lastMessage = {
      messageId: lm.messageId.toString(),
      senderId: lm.senderId,
      sender: lm.sender
        ? {
            userId: lm.sender.userId,
            displayName: lm.sender.displayName ?? null,
            avatarUrl: lm.sender.avatarUrl ?? null,
          }
        : null,
      previewText: lm.previewText,
      isDeleted: lm.isDeleted,
      attachmentCount: lm.attachmentCount,
      createdAt: Number(lm.createdAt),
    };
  }

  const conv: InternalConversation = {
    channelId,
    channelType,
    name,
    displayTitle: "",
    isPublic: item.isPublic,
    metadata: { ...item.metadata } as ChatChannelMetadata,
    createdAt: Number(item.createdAt),
    otherUser,
    lastReceivedMessageId: fromOptionalBigIntId(item.lastReceivedMessageId),
    lastReadMessageId: fromOptionalBigIntId(item.lastReadMessageId),
    lastMessage,
    unreadCount: item.unreadCount,
    hasUnread: item.unreadCount > 0,
    localReadWatermarkId: null,
    lastMessageSource: source,
    mutedUntil: item.mutedUntil !== undefined ? Number(item.mutedUntil) : null,
  };
  conv.displayTitle = computeConversationDisplayTitle(conv);
  return conv;
}

export function isPresenceJoined(action: PresenceEvent_Action): boolean {
  return action === PresenceEvent_Action.JOINED;
}

/**
 * Extracts `clientSeq` from any correlated Ack, Response, or Error `ServerFrame`.
 * Unsolicited server push events return `null`.
 */
export function extractClientSeq(frame: ServerFrame): number | null {
  const p = frame.payload;
  switch (p.case) {
    case "error":
    case "joinChannelAck":
    case "joinChannelsAck":
    case "leaveChannelAck":
    case "sendMessageAck":
    case "messagesPage":
    case "fetchMessagesByIdsResponse":
    case "editMessageAck":
    case "deleteMessageAck":
    case "forwardMessageAck":
    case "upsertReactionAck":
    case "removeReactionAck":
    case "checkPresenceResponse":
    case "createSelfAck":
    case "createDmAck":
    case "createGroupAck":
    case "channelMembersPage":
    case "conversationsPage":
    case "fetchChannelResponse":
    case "fetchDmPeersResponse":
    case "updateChannelMetadataAck":
    case "leaveGroupAck":
    case "deleteChannelAck":
    case "updateUserProfileAck":
    case "updateUserMetadataAck":
    case "markChannelReadAck":
    case "markChannelReceivedAck":
    case "syncChannelResponse":
      return p.value.clientSeq;
    default:
      return null;
  }
}

export type { ClientFrame, ServerFrame };
