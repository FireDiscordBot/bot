import { Fire } from "@fire/lib/Fire";
import { PartialQuoteDestination } from "@fire/lib/interfaces/messages";
import { CommandUtil } from "@fire/lib/util/commandutil";
import { constants, i18nOptions } from "@fire/lib/util/constants";
import Filters from "@fire/src/modules/filters";
import centra from "centra";
import { Snowflake } from "discord-api-types/globals";
import { PermissionFlagsBits } from "discord-api-types/v9";
import {
  BaseMessageComponentV2,
  BaseSelectMenu,
  Channel,
  Collection,
  Constants,
  ContainerComponent,
  DMChannel,
  DiscordAPIError,
  EmojiIdentifierResolvable,
  FileComponent,
  Formatters,
  GuildChannel,
  GuildTextBasedChannel,
  HTTPAttachmentData,
  MediaGalleryComponent,
  MediaGalleryItem,
  Message,
  MessageActionRow,
  MessageAttachment,
  MessageButton,
  MessageEmbed,
  MessageFlags,
  MessagePayload,
  MessageReaction,
  MessageSelectMenu,
  NewsChannel,
  Partialize,
  Permissions,
  ReplyMessageOptions,
  SectionComponent,
  StageChannel,
  Structures,
  TextDisplayComponent,
  ThreadChannel,
  ThumbnailComponent,
  Util,
  VoiceChannel,
  Webhook,
  WebhookClient,
} from "discord.js";
import { MessageButtonStyles } from "discord.js/typings/enums";
import {
  RawMessageData,
  RawMessagePayloadData,
} from "discord.js/typings/rawDataTypes";
import Semaphore from "semaphore-async-await";
import { Range } from "../util/clientutil";
import { Language, LanguageKeys } from "../util/language";
import { FireGuild } from "./guild";
import { FireMember } from "./guildmember";
import { FireTextChannel } from "./textchannel";
import { FireUser } from "./user";

const { regexes, imageExts, audioExts, videoExts } = constants;

const EIGHT_MIB = 8_388_608;

export const isMediaAttachment = (attachment: MessageAttachment) =>
  attachment.contentType?.startsWith("image/") ||
  attachment.contentType?.startsWith("video/");

type RawAttachmentDataArray = {
  attachment: Buffer;
  name: string;
  description?: string;
  spoiler?: boolean;
  duration?: number;
  waveform?: string;
}[];

export interface FireMessageSnapshot extends Partialize<
  FireMessage,
  null,
  Exclude<
    keyof FireMessage,
    | "attachments"
    | "client"
    | "components"
    | "content"
    | "createdTimestamp"
    | "editedTimestamp"
    | "embeds"
    | "flags"
    | "mentions"
    | "stickers"
    | "type"
  >
> {}

export class FireMessage extends Message {
  declare channel:
    | DMChannel
    | FireTextChannel
    | NewsChannel
    | ThreadChannel
    | StageChannel
    | VoiceChannel;
  invWtfResolved: Collection<string, { invite?: string; url?: string }>;
  savedQuoteData: { nsfw: boolean; name: string; guildId: Snowflake };
  declare messageSnapshots: Collection<string, FireMessageSnapshot>;
  declare member: FireMember;
  savedToQuoteBy: Snowflake;
  declare guild: FireGuild;
  declare author: FireUser;
  isSavedToQuote: boolean;
  quoteSavedAt?: number;
  declare client: Fire;
  deleteReason: string;
  starLock: Semaphore;
  selfDelete: boolean;
  util?: CommandUtil;
  sentUpsell = false;
  silent?: boolean;

  constructor(client: Fire, data: RawMessageData) {
    super(client, data);
    this.silent = false;
    this.isSavedToQuote = false;
    this.content = this.content ?? "";
    if (this.content?.toLowerCase().endsWith(" --silent")) {
      this.content = this.content.slice(0, this.content.length - 9).trimEnd();
      if (!this.attachments.size) this.silent = true;
    }
    const language = this.guild ? this.guild?.language : this.author?.language;
    if (language)
      if (this.type == "RECIPIENT_ADD" && this.channel instanceof ThreadChannel)
        this.content = language.get("TICKET_RECIPIENT_ADD", {
          author: this.author.toString(),
          added: this.mentions.users.first()?.toString(),
        }) as string;
      else if (
        this.type == "RECIPIENT_REMOVE" &&
        this.channel instanceof ThreadChannel
      )
        this.content = language.get("TICKET_RECIPIENT_REMOVE", {
          author: this.author.toString(),
          removed: this.mentions.users.first()?.toString(),
        }) as string;
      else if (
        this.type == "CHANNEL_NAME_CHANGE" &&
        this.channel instanceof ThreadChannel
      )
        this.content = language.get("TICKET_THREAD_RENAME", {
          author: this.author.toString(),
          name: "**" + this.cleanContent + "**",
        });

    this.invWtfResolved = new Collection();
  }

  get language() {
    return (
      (this.author?.settings.has("utils.language")
        ? this.author.language
        : this.guild?.language) ?? this.client.getLanguage("en-US")
    );
  }

  get shard() {
    if (this.guildId) return this.client.util.getShard(this.guildId);
    else return 0;
  }

  get source() {
    return this.guild
      ? `${this.guild} (${this.guild.id})`
      : this.guildId
        ? "User App"
        : this.channel.type == "DM"
          ? "DM"
          : "Unknown";
  }

  get premium() {
    return (
      this.client.util?.premium.has(this.guildId) ||
      this.client.util?.premium.some(
        (premium) => premium.user == this.author.id
      )
    );
  }

  get paginator() {
    return this.client.util.paginators.get(this.id) ?? null;
  }

  // TODO: remove when djs Util.removeMentions is removed
  // @ts-ignore (it is a getter, not a property)
  get cleanContent() {
    return this.content == null
      ? null
      : this.content
          .replace(/<@!?[0-9]+>/g, (input) => {
            const id = input.replace(/<|!|>|@/g, "");
            if (this.channel.type === "DM") {
              const user = this.channel.client.users.cache.get(id);
              return user ? `@${user.username}` : input;
            }

            const member = this.channel.guild.members.cache.get(
              id
            ) as FireMember;
            if (member) {
              return `@${member.globalName}`;
            } else {
              const user = this.channel.client.users.cache.get(id);
              return user ? `@${user.username}` : input;
            }
          })
          .replace(/<#[0-9]+>/g, (input) => {
            const mentionedChannel = this.client.channels.cache.get(
              input.replace(/<|#|>/g, "")
            );
            return mentionedChannel
              ? `#${(mentionedChannel as GuildChannel).name}`
              : input;
          })
          .replace(/<@&[0-9]+>/g, (input) => {
            if (this.channel.type === "DM") return input;
            const role = this.channel.guild.roles.cache.get(
              input.replace(/<|@|>|&/g, "")
            );
            return role ? `@${role.name}` : input;
          });
  }

  hasInteractiveComponents() {
    const components = [];
    for (const component of this.components) {
      components.push(component);
      if ("components" in component)
        components.push(
          ...component.components.flatMap((c) =>
            "components" in c ? c.components : c
          )
        );
      if ("accessory" in component) components.push(component.accessory);
    }
    return components.some(
      (component) =>
        component instanceof MessageButton ||
        component instanceof BaseSelectMenu
    );
  }

  async getSystemContent() {
    const lang = this.guild?.language ?? this.language;
    const user =
      this.member?.nickname ?? this.author?.globalName ?? this.author?.username;
    if (this.type == "GUILD_MEMBER_JOIN")
      return lang.get(
        `QUOTE_SYSTSEM_MESSAGE_JOIN.JOIN_MESSAGE_${
          (this.createdTimestamp % 13) as Range<0, 12>
        }`,
        { member: user }
      );
    else if (this.type == "CHANNEL_FOLLOW_ADD")
      return lang.get("QUOTE_SYSTEM_MESSAGE_FOLLOW_ADD", {
        user,
        channel: this.content,
      });
    else if (this.type == "CHANNEL_NAME_CHANGE")
      return lang.get("QUOTE_SYSTEM_MESSAGE_CHANNEL_RENAME", {
        user,
        name: this.content,
      });
    else if (this.type == "CHANNEL_PINNED_MESSAGE" && this.reference?.messageId)
      return lang.get("QUOTE_SYSTEM_MESSAGE_PINNED", {
        user,
        link: `https://discord.com/channels/${this.guildId}/${this.channelId}/${this.reference?.messageId}`,
      });
    else if (this.type == "CHANNEL_PINNED_MESSAGE")
      return lang.get("QUOTE_SYSTEM_MESSAGE_PINNED_NO_LINK", {
        user,
      });
    else if (this.type == "GUILD_DISCOVERY_DISQUALIFIED")
      return lang.get("QUOTE_SYSTEM_MESSAGE_DISCOVERY_DISQUALIFIED");
    else if (this.type == "GUILD_DISCOVERY_GRACE_PERIOD_FINAL_WARNING")
      return lang.get("QUOTE_SYSTEM_MESSAGE_DISCOVERY_FINAL_WARN");
    else if (this.type == "GUILD_DISCOVERY_GRACE_PERIOD_INITIAL_WARNING")
      return lang.get("QUOTE_SYSTEM_MESSAGE_DISCOVERY_INITIAL_WARN");
    else if (this.type == "GUILD_DISCOVERY_REQUALIFIED")
      return lang.get("QUOTE_SYSTEM_MESSAGE_DISCOVERY_REQUALIFIED");
    else if (this.type == "RECIPIENT_ADD") {
      let member: FireMember;
      const mentioned = this.mentions.users.first() as FireUser;
      if (mentioned) {
        member = (await this.guild.members
          .fetch(mentioned)
          .catch(() => {})) as FireMember;
        return lang.get("QUOTE_SYSTEM_MESSAGE_RECIPIENT_ADD", {
          author: user,
          user: member?.display ?? mentioned?.display,
        });
      } else {
        return lang.get("QUOTE_SYSTEM_MESSAGE_RECIPIENT_ADD_NO_USER", {
          author: user,
        });
      }
    } else if (this.type == "RECIPIENT_REMOVE") {
      let member: FireMember;
      const mentioned = this.mentions.users.first() as FireUser;
      if (mentioned) {
        member = (await this.guild.members
          .fetch(mentioned)
          .catch(() => {})) as FireMember;
        return lang.get("QUOTE_SYSTEM_MESSAGE_RECIPIENT_REMOVE", {
          author: user,
          user: member?.display ?? mentioned?.display,
        });
      } else {
        return lang.get("QUOTE_SYSTEM_MESSAGE_RECIPIENT_REMOVE_NO_USER", {
          author: user,
        });
      }
    } else if (this.type == "THREAD_CREATED" && this.thread)
      return lang.get("QUOTE_SYSTEM_MESSAGE_THREAD_CREATED", {
        user,
        name: this.thread.name,
        link: `https://discord.com/channels/${this.guildId}/${this.thread.id}`,
      });
    else if (this.type == "THREAD_CREATED")
      return lang.get("QUOTE_SYSTEM_MESSAGE_THREAD_CREATED_NO_LINK", {
        user,
        name: this.content,
      });
    else if (this.type == "USER_PREMIUM_GUILD_SUBSCRIPTION")
      return lang.get(
        this.content
          ? "QUOTE_SYSTEM_MESSAGE_BOOST_MULTIPLE"
          : "QUOTE_SYSTEM_MESSAGE_BOOST_ONCE",
        {
          user,
          amount: this.content,
        }
      );
    else if (this.type?.startsWith("USER_PREMIUM_GUILD_SUBSCRIPTION_TIER_")) {
      const tier = this.type.split("_").pop();
      return lang.get(
        this.content
          ? "QUOTE_SYSTEM_MESSAGE_BOOST_TIER_MULTIPLE"
          : "QUOTE_SYSTEM_MESSAGE_BOOST_TIER_ONCE",
        {
          user,
          tier,
          amount: this.content,
          guild: this.guild.name,
        }
      );
    } else if (this.type == "GUILD_APPLICATION_PREMIUM_SUBSCRIPTION")
      return lang.get("QUOTE_SYSTEM_MESSAGE_APPLICATION_PREMIUM_SUBSCRIPTION", {
        user: this.author.displayName,
        application: this.application.name,
      });

    // if we get down here, just return the regular content because it's probably an unknown type
    return this.content;
  }

  async send(key: LanguageKeys, args?: i18nOptions) {
    if (!this.channel) return;
    let upsell: MessageEmbed | false;
    if (args?.includeSlashUpsell)
      upsell = await this.client.util.getSlashUpsellEmbed(this);
    return this.channel.send({
      content: this.language.get(key, {
        ...args,
        identity:
          this.guild?.premium && this.guild.members.me?.nickname
            ? this.guild.members.me.nickname
            : constants.botName,
      }),
      allowedMentions: args?.allowedMentions,
      components: args?.components,
      reply: args?.reply,
      embeds: upsell
        ? [upsell, ...(args.embeds?.length ? args.embeds : [])]
        : (args?.embeds ?? []),
    });
  }

  async reply(options: string | MessagePayload | ReplyMessageOptions) {
    if (
      !this.channel ||
      (this.guild &&
        !this.guild.members.me
          ?.permissionsIn(this.channelId)
          .has(
            PermissionFlagsBits.ViewChannel |
              PermissionFlagsBits.ReadMessageHistory |
              PermissionFlagsBits.SendMessages
          ))
    )
      return this; // we need to return a message to prevent issues so just return this
    return (await super.reply(options)) as FireMessage;
  }

  async success(
    key: LanguageKeys,
    args?: i18nOptions
  ): Promise<MessageReaction | Message | void> {
    if (!this.channel) return;
    let upsell: MessageEmbed | false;
    if (args?.includeSlashUpsell)
      upsell = await this.client.util.getSlashUpsellEmbed(this);
    return !key
      ? this.react(this.client.util.useEmoji("success")).catch(() => {})
      : this.channel.send({
          content: this.language.getSuccess(key, {
            ...args,
            identity:
              this.guild?.premium && this.guild.members.me?.nickname
                ? this.guild.members.me.nickname
                : constants.botName,
          }),
          allowedMentions: args?.allowedMentions,
          components: args?.components,
          reply: args?.reply,
          embeds: upsell ? [upsell] : undefined,
        });
  }

  async warn(
    key: LanguageKeys,
    args?: i18nOptions
  ): Promise<MessageReaction | Message | void> {
    if (!this.channel) return;
    let upsell: MessageEmbed | false;
    if (args?.includeSlashUpsell)
      upsell = await this.client.util.getSlashUpsellEmbed(this);
    return !key
      ? this.react(this.client.util.useEmoji("warning")).catch(() => {})
      : this.reply({
          content: this.language.getWarning(key, {
            ...args,
            identity:
              this.guild?.premium && this.guild.members.me?.nickname
                ? this.guild.members.me.nickname
                : constants.botName,
          }),
          allowedMentions: args?.allowedMentions,
          components: args?.components,
          failIfNotExists: false,
          embeds: upsell ? [upsell] : undefined,
        });
  }

  async error(
    key: LanguageKeys,
    args?: i18nOptions
  ): Promise<MessageReaction | Message | void> {
    if (!this.channel) return;
    let upsell: MessageEmbed | false;
    if (args?.includeSlashUpsell)
      upsell = await this.client.util.getSlashUpsellEmbed(this);
    return !key
      ? this.react(this.client.util.useEmoji("error")).catch(() => {})
      : this.reply({
          content: this.language.getError(key, {
            ...args,
            identity:
              this.guild?.premium && this.guild.members.me?.nickname
                ? this.guild.members.me.nickname
                : constants.botName,
          }),
          allowedMentions: args?.allowedMentions,
          components: args?.components,
          failIfNotExists: false,
          embeds: upsell ? [upsell] : undefined,
        });
  }

  async react(emoji: EmojiIdentifierResolvable) {
    if (
      (this.channel instanceof ThreadChannel && this.channel.archived) ||
      !this.channel
    )
      return;
    return await super.react(emoji);
  }

  hasExperiment(id: string, projectName?: string) {
    return (
      this.guild?.hasExperiment(id, projectName) ||
      this.author.hasExperiment(id, projectName)
    );
  }

  async delete(options?: { timeout?: number; reason?: string }) {
    if (options?.timeout) await this.client.util.sleep(options.timeout);
    if (this.paginator) this.client.util.paginators.delete(this.id);
    // e.g. if deleted before timeout finishes
    // (which is the reason why timeout was removed)
    // https://github.com/discordjs/discord.js/pull/4999
    if (this.deleted) return this;
    return (await super.delete().then((m: FireMessage) => {
      m.selfDelete = true;
      if (options?.reason) m.deleteReason = options.reason;
      return m;
    })) as FireMessage;
  }

  async quote(
    destination: GuildTextBasedChannel | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    webhook?: WebhookClient,
    debug?: string[]
  ) {
    // check for forwarded message from guilds on current cluster
    if (
      this.reference?.type == Constants.MessageReferenceType.FORWARD &&
      this.client.guilds.cache.has(this.reference.guildId)
    ) {
      const guild = this.client.guilds.cache.get(this.reference.guildId);
      if (!guild) return; // unsure how this would happen but likely best to ignore
      const channel = guild.channels.cache.get(this.reference.channelId);
      if (!channel || !("messages" in channel)) return; // same here
      const message = (await channel.messages
        .fetch(this.reference.messageId)
        .catch(() => {})) as FireMessage;
      if (message)
        return await message.quote(destination, quoter, webhook, debug);
    }

    let snapshot: FireMessageSnapshot;
    if (
      this.reference?.type == Constants.MessageReferenceType.FORWARD &&
      this.messageSnapshots.size
    )
      snapshot = this.messageSnapshots.first();

    // check for quoteable content first
    if (
      !(snapshot ?? this).content &&
      !(snapshot ?? this).embeds.length &&
      !(snapshot ?? this).attachments.size &&
      !(snapshot ?? this).components.length &&
      !(await (snapshot ?? this).getSystemContent())
    )
      return "empty";

    let thread: ThreadChannel;
    if (destination instanceof ThreadChannel) {
      // we can't assign thread to destination since we're reassigning it
      thread = this.client.channels.cache.get(destination.id) as ThreadChannel;
      destination = destination.parent as FireTextChannel;
    }

    // Saved quotes will bypass most of this method as we don't need permission checks
    // as you can only save a message you can see
    if (this.isSavedToQuote) {
      if (debug) debug.push("Saved quote, taking alternate route");
      if (this.author.system && !quoter.isSuperuser()) {
        if (debug) debug.push("Cannot quote a system message");
        return "system";
      }
      if (this.savedQuoteData.nsfw && !destination.nsfw) return "nsfw";

      const canUseAttachmentsInWebhook =
        !(snapshot ?? this).attachments.size ||
        (!(snapshot ?? this).content &&
          (snapshot ?? this).attachments.every(isMediaAttachment)) ||
        (snapshot ?? this).attachments.reduce((size, attach) => {
          if (
            attach.size + size > EIGHT_MIB &&
            (snapshot ?? this).content &&
            (snapshot ?? this).content.length + attach.url.length + 2 <= 2000
          )
            // we can append the url of this
            return size;
          return size + attach.size;
        }, 0) <= EIGHT_MIB;
      const useWebhooks = webhook
        ? true
        : (typeof destination.fetchWebhooks == "function" &&
          typeof destination.createWebhook == "function" &&
          destination.guild
            ? "permissions" in destination
              ? true // PartialQuoteDestination will always allow webhooks currently
              : destination
                  .permissionsFor(destination.guild.members.me)
                  .has(PermissionFlagsBits.ManageWebhooks)
            : false) && canUseAttachmentsInWebhook;

      return useWebhooks
        ? await this.webhookQuote(destination, quoter, webhook, thread, debug)
        : await this.componentsQuote(destination, quoter, thread, debug);
    } else if (this.channel.type == "DM") {
      if (debug) debug.push("Message is in DMs");
      return "dm";
    }

    if (quoter instanceof FireUser && destination.guild) {
      if (debug)
        debug.push(
          "Quoter is FireUser and message was not saved, can't continue with permission checks"
        );
      return "permissions";
    }

    const channel =
      this.channel instanceof ThreadChannel
        ? this.channel.parent
        : (this.channel as FireTextChannel);
    if (this.author.system && !quoter.isSuperuser()) {
      if (debug) debug.push("Cannot quote a system message");
      return "system";
    }
    if (channel.nsfw && !destination?.nsfw) return "nsfw";
    const isLurkable =
      this.guild.roles.everyone
        .permissionsIn(channel)
        .has(PermissionFlagsBits.ViewChannel) &&
      this.guild.roles.everyone
        .permissionsIn(channel)
        .has(PermissionFlagsBits.ReadMessageHistory);
    if (debug) debug.push(`Is lurkable: ${isLurkable}`);
    let member: FireMember;
    if (this.guild.id == destination?.guild?.id && quoter instanceof FireMember)
      member = quoter;
    else if (
      !this.guild.features?.includes("DISCOVERABLE") ||
      (this.guild.features?.includes("DISCOVERABLE") && !isLurkable)
    ) {
      if (this.guild.id != destination?.guild?.id)
        member = (await this.guild.members
          .fetch({ user: quoter, cache: false })
          .catch(() => undefined)) as FireMember;
      else if (quoter instanceof FireMember) member = quoter;
    }

    if (debug && member)
      debug.push(
        `Member is of type ${member?.constructor.name ?? typeof member}`
      );

    // prevent quoting essential staff channels unless team
    if (
      (this.channel.parentId == "880668123823476776" ||
        this.channel.parentId == "880194543901900831") &&
      !member?.roles.cache.has("885232499729518622")
    )
      return "forbidden";

    // check thread members if private thread
    if (this.channel.type == "GUILD_PRIVATE_THREAD") {
      const threadMember = await (this.channel as ThreadChannel).members.fetch(
        quoter,
        { cache: false }
      );
      if (
        !threadMember ||
        (threadMember instanceof Collection && !threadMember.has(quoter.id))
      ) {
        if (debug)
          debug.push(
            "Cannot quote a message from a thread you are not a member of"
          );
        return "permissions";
      }
    } else if (
      !this.guild.features?.includes("DISCOVERABLE") ||
      (this.guild.features?.includes("DISCOVERABLE") && !isLurkable)
    )
      if (
        !member ||
        !member.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel)
      ) {
        if (debug)
          debug.push(
            "Cannot quote a message from a non-lurkable channel you do not have access to"
          );
        return "permissions";
      }

    const canUseAttachmentsInWebhook =
      !this.attachments.size ||
      this.attachments.every(isMediaAttachment) ||
      this.attachments.reduce((size, attach) => {
        if (
          attach.size + size > EIGHT_MIB &&
          this.content &&
          this.content.length + attach.url.length + 2 < 2000
        )
          // we can append the url to the content
          // to avoid any 413s
          return size;
        return size + attach.size;
      }, 0) <= EIGHT_MIB ||
      !this.content;
    const useWebhooks = webhook
      ? true
      : (typeof destination.fetchWebhooks == "function" &&
        typeof destination.createWebhook == "function" &&
        destination.guild
          ? "permissions" in destination
            ? !!webhook // PartialQuoteDestination will always allow webhooks if one is present
            : destination
                .permissionsFor(destination.guild.members.me)
                .has(PermissionFlagsBits.ManageWebhooks)
          : false) && canUseAttachmentsInWebhook;

    return useWebhooks
      ? await this.webhookQuote(destination, quoter, webhook, thread, debug)
      : await this.componentsQuote(destination, quoter, thread, debug);
  }

  private async webhookQuote(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    webhook?: WebhookClient,
    thread?: ThreadChannel,
    debug?: string[],
    usernameOverride?: string
  ) {
    let hook: Webhook | WebhookClient = webhook;
    const filters = this.client.getModule("filters") as Filters;
    const destinationGuild = destination.guild as FireGuild;
    // todo: check if we can just fetch and use that?
    // will be a bit fucky but should work
    // const destinationGuild =
    //   "guild_id" in destination
    //     ? ((await this.client.guilds.fetch(destination.guild_id)) as FireGuild)
    //     : (destination.guild as FireGuild);
    const foreignDestination =
      ("guild_id" in destination
        ? destination.guild_id
        : destinationGuild.id) != this.guildId;
    if (destinationGuild && !destinationGuild?.quoteHooks)
      destinationGuild.quoteHooks = new Collection();
    if (!destinationGuild?.quoteHooks.has(destination.id)) {
      const hooks =
        typeof destination.fetchWebhooks == "function"
          ? await destination.fetchWebhooks().catch(() => {})
          : null;
      if (hooks && !hook)
        hook = hooks
          ?.filter(
            (hook) =>
              !!hook.token &&
              hook.channelId == destination.id &&
              (this.hasInteractiveComponents()
                ? hook.owner.id == this.client.user.id
                : true)
          )
          ?.first();
      if (!hook && typeof destination.createWebhook == "function") {
        hook = await destination
          .createWebhook("Fire Quotes", {
            avatar: this.client.user.displayAvatarURL({
              size: 2048,
              format: "png",
            }),
            reason: (destination.guild as FireGuild).language.get(
              "QUOTE_WEBHOOK_CREATE_REASON"
            ) as string,
          })
          .catch(() => null);
        if (!hook) {
          if (debug)
            debug.push(
              "Failed to create webhook, falling back to component quote"
            );
          return await this.componentsQuote(destination, quoter, thread, debug);
        }
      }
    } else hook = destinationGuild?.quoteHooks.get(destination.id);
    // if hook doesn't exist by now, something went wrong
    // and it's best to just ignore it
    if (!hook) {
      if (debug)
        debug.push("Failed to get webhook or cached webhook is invalid");
      return;
    }
    if (hook instanceof Webhook && hook.channelId != destination.id) {
      destinationGuild?.quoteHooks.delete(destination.id);
      // return to top of method, pass webhook arg as null to try avoid infinite loop
      return await this.webhookQuote(destination, quoter, null, thread, debug);
    }
    destinationGuild?.quoteHooks.set(destination.id, hook);

    // if we've ended up here with a forwarded message,
    // it's not one we can get the original for, so we use
    // the snapshot to build the body of the quote
    let snapshot: FireMessageSnapshot;
    if (
      this.reference?.type == Constants.MessageReferenceType.FORWARD &&
      this.messageSnapshots.size
    )
      snapshot = this.messageSnapshots.first();

    let content = this.system
      ? await this.getSystemContent()
      : (snapshot ?? this).content;
    const embeds = (snapshot ?? this).embeds.filter(
      (embed) =>
        !(snapshot ?? this).content?.includes(embed.url) &&
        !this.isImageEmbed(embed)
    );
    let components = [...(snapshot ?? this).components];

    const isAutoMod = this.type == "AUTO_MODERATION_ACTION";
    if (isAutoMod)
      components = [
        new ContainerComponent()
          .setColor("#5765F2")
          .setComponents(
            this.getAutomodComponents(
              destinationGuild?.language ?? quoter.language
            )
          ),
      ];
    else if (content) {
      if (!quoter?.isSuperuser() && !(snapshot ?? this).system) {
        content = await filters
          .runReplace(content, quoter)
          .catch(() => content);
      }
      for (const [, user] of (snapshot ?? this).mentions.users)
        content = content.replaceAll(
          (user as FireUser).toMention(),
          `@${user}`
        );
      if (foreignDestination) {
        for (const [, role] of (snapshot ?? this).mentions.roles)
          content = content.replaceAll(
            role.toString(),
            `@${role.name ?? "Unknown Role"}`
          );
      }
      for (const [, channel] of (snapshot ?? this).mentions.channels)
        if (channel instanceof GuildChannel) {
          const VIEW_CHANNEL = PermissionFlagsBits.ViewChannel;
          const canView =
            quoter instanceof FireMember
              ? quoter.permissionsIn(channel).has(VIEW_CHANNEL)
              : "permissions" in destination
                ? (BigInt(
                    (destination as PartialQuoteDestination).permissions
                  ) &
                    VIEW_CHANNEL) ==
                  VIEW_CHANNEL
                : this.guild?.roles.everyone
                    .permissionsIn(channel)
                    .has(VIEW_CHANNEL);
          if (foreignDestination && canView)
            content = content.replaceAll(
              channel.toString(),
              `#${channel.name}`
            );
          else if (!canView)
            content = content.replaceAll(
              channel.toString(),
              (destinationGuild?.language ?? quoter.language).get(
                "QUOTE_CHANNEL_NO_ACCESS"
              )
            );
        }

      if (
        content.length > 2000 &&
        (components.length ||
          embeds.length ||
          ((snapshot ?? this).attachments.size &&
            !(snapshot ?? this).attachments.every(isMediaAttachment)) ||
          content.length > 4000)
      )
        return "QUOTE_PREMIUM_INCREASED_LENGTH";
      else if (
        !embeds.length &&
        (!(snapshot ?? this).attachments.size ||
          (snapshot ?? this).attachments.every(isMediaAttachment)) &&
        content.length > 2000
      )
        components.unshift(new TextDisplayComponent({ content }));
    }
    if (embeds.length)
      for (const embed of embeds) {
        // Replace user mentions
        const userMentions = [];
        if (embed.description)
          try {
            userMentions.push(
              ...embed.description
                .matchAll(regexes.discord.userMention)
                .map((match) => match[1])
            );
          } catch {}
        if (embed.fields.length)
          embed.fields.forEach((field) => {
            if (field.value)
              userMentions.push(
                ...field.value.matchAll(regexes.discord.userMention)
              );
          });

        const members = await this.guild?.members
          .fetch({
            user: userMentions,
          })
          .catch(() => {});
        if (members && members.size) {
          if (embed.description)
            embed.setDescription(
              embed.description.replaceAll(
                regexes.discord.userMention,
                (full, id) => {
                  const member = members.get(id);
                  return member ? `@${member}` : full;
                }
              )
            );
          if (embed.fields.length)
            embed.setFields(
              embed.fields.map((field) => {
                field.value = field.value.replaceAll(
                  regexes.discord.userMention,
                  (full, id) => {
                    const member = members.get(id);
                    return member ? `@${member}` : full;
                  }
                );
                return field;
              })
            );
        }

        // We don't need to replace the rest
        // if we're in the same guild as the message
        if (!foreignDestination) continue;

        // Replace role mentions
        if (embed.description)
          embed.setDescription(
            embed.description.replaceAll(
              regexes.discord.roleMention,
              (full, id) => {
                const role = this.guild?.roles.cache.get(id);
                return role ? `@${role.name}` : full;
              }
            )
          );
        if (embed.fields.length)
          embed.setFields(
            embed.fields.map((field) => {
              field.value = field.value.replaceAll(
                regexes.discord.roleMention,
                (full, id) => {
                  const role = this.guild?.roles.cache.get(id);
                  return role ? `@${role.name}` : full;
                }
              );
              return field;
            })
          );

        // Replace channel mentions
        if (embed.description)
          embed.setDescription(
            embed.description.replaceAll(
              regexes.discord.channelMention,
              (full, id) => {
                const channel = this.guild?.channels.cache.get(id);
                return channel ? `#${channel.name}` : full;
              }
            )
          );
        if (embed.fields.length)
          embed.setFields(
            embed.fields.map((field) => {
              field.value = field.value.replaceAll(
                regexes.discord.channelMention,
                (full, id) => {
                  const channel = this.guild?.channels.cache.get(id);
                  return channel ? `#${channel.name}` : full;
                }
              );
              return field;
            })
          );
      }
    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;
    if (!canEmbed && content) content = this.client.util.supressLinks(content);
    if (
      (!content ||
        (components[0] instanceof TextDisplayComponent &&
          components[0].content == content)) &&
      !embeds.length &&
      (snapshot ?? this).attachments.size &&
      (snapshot ?? this).attachments.every(isMediaAttachment) &&
      canAttach
    ) {
      components.push(
        new MediaGalleryComponent().addItems(
          (snapshot ?? this).attachments.map((attachment) =>
            new MediaGalleryItem()
              .setMedia(attachment.url)
              .setDescription(attachment.description)
              .setSpoiler(attachment.spoiler)
          )
        )
      );
    } else if (canAttach && (snapshot ?? this).attachments.size) {
      const tooLargeAttachments = (snapshot ?? this).attachments.filter(
        (a) => a.size > EIGHT_MIB
      );
      for (const [, attach] of tooLargeAttachments)
        if (content.length + attach.url.length + 2 <= 2000)
          content += `\n${attach.url}`;

      const finalAttachments = (snapshot ?? this).attachments.filter(
        (a) => a.size <= EIGHT_MIB
      );

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
        duration: attach.duration,
        waveform: attach.waveform,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
            duration: info[index].duration,
            waveform: info[index].waveform,
          });
      }
    }
    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember);

    if (components.length)
      for (const [rowIndex, component] of components.entries()) {
        if (
          component instanceof MessageActionRow &&
          this.author.id != this.client?.user?.id
        )
          for (const [componentIndex, c] of component.components.entries()) {
            if (c instanceof MessageButton && c.style != "LINK")
              c.setCustomId(
                `quote_copy${rowIndex}${componentIndex}${this.client.util.randInt(
                  0,
                  +new Date()
                )}`
              );
            else if (c instanceof MessageSelectMenu)
              c.setCustomId(
                `quote_copy${rowIndex}${componentIndex}${this.client.util.randInt(
                  0,
                  +new Date()
                )}`
              );
            if (c instanceof MessageButton && c.style == "LINK")
              if (await filters.isFiltered(c.url, quoter)) c.setURL("");
            component.components = component.components.filter((c) => {
              if (c instanceof MessageButton && c.style == "LINK")
                return !!c.url;
              else return true;
            });
          }
        else if (component instanceof SectionComponent) {
          if (
            component.accessory instanceof MessageButton &&
            component.accessory.style != "LINK"
          )
            component.accessory.setCustomId(
              `quote_copy${rowIndex}.accessory${this.client.util.randInt(
                0,
                +new Date()
              )}`
            );
          else if (
            component.accessory instanceof MessageButton &&
            component.accessory.style == "LINK"
          )
            if (await filters.isFiltered(component.accessory.url, quoter))
              component.setAccessory(null);
        } else if (component instanceof FileComponent) {
          if (component.size > EIGHT_MIB) continue;
          const fileReq = await centra(component.file.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {});
          if (fileReq && fileReq.statusCode == 200) {
            attachments.push({
              attachment: fileReq.body,
              name: component.name,
            });
            component.setFile(component.name);
          }
        } else if (
          component instanceof ContainerComponent &&
          component.components.some(
            (c) => c instanceof FileComponent || c instanceof MessageActionRow
          )
        ) {
          for (const contained of component.components) {
            if (contained instanceof FileComponent) {
              if (contained.size > EIGHT_MIB) continue;
              const fileReq = await centra(contained.file.url)
                .header("User-Agent", this.client.manager.ua)
                .send()
                .catch(() => {});
              if (fileReq && fileReq.statusCode == 200) {
                attachments.push({
                  attachment: fileReq.body,
                  name: contained.name,
                });
                contained.setFile(contained.name);
              }
            } else if (contained instanceof MessageActionRow) {
              if (
                contained instanceof MessageActionRow &&
                this.author.id != this.client?.user?.id
              )
                for (const [
                  componentIndex,
                  c,
                ] of contained.components.entries()) {
                  if (c instanceof MessageButton && c.style != "LINK")
                    c.setCustomId(
                      `quote_copy${rowIndex}${componentIndex}${this.client.util.randInt(
                        0,
                        +new Date()
                      )}`
                    );
                  else if (c instanceof MessageSelectMenu)
                    c.setCustomId(
                      `quote_copy${rowIndex}${componentIndex}${this.client.util.randInt(
                        0,
                        +new Date()
                      )}`
                    );
                  if (c instanceof MessageButton && c.style == "LINK")
                    if (await filters.isFiltered(c.url, quoter)) c.setURL("");
                  contained.components = contained.components.filter((c) => {
                    if (c instanceof MessageButton && c.style == "LINK")
                      return !!c.url;
                    else return true;
                  });
                }
            }
          }
        }
      }

    // remove invalid file components
    components = components.filter(
      (c) =>
        !(c instanceof FileComponent) ||
        (c.file.url.startsWith("attachment://") &&
          attachments.find((a) => a.name == c.name))
    );
    for (const component of components) {
      if (component instanceof ContainerComponent)
        component.components = component.components.filter(
          (c) =>
            !(c instanceof FileComponent) ||
            (c.file.url.startsWith("attachment://") &&
              attachments.find((a) => a.name == c.name))
        );
    }

    const username =
      usernameOverride ||
      (this.system && this.guild && this.reference?.guildId != this.guild.id
        ? this.guild?.name
        : member
          ? member.display.replace(/#0000/gim, "")
          : this.author.display.replace(/#0000/gim, ""));

    const flags = new MessageFlags((snapshot ?? this).flags);
    if (
      components.some(
        (component) => component instanceof BaseMessageComponentV2
      )
    )
      flags.add("IS_COMPONENTS_V2");

    if (
      flags.has("IS_VOICE_MESSAGE") &&
      !(
        "permissions" in destination
          ? new Permissions(BigInt(destination.permissions))
          : (quoter instanceof FireMember
              ? quoter
              : // we'll just use ourselves as a fallback
                // if the quoter is a user
                destination.guild.members.me
            ).permissionsIn(destination)
      ).has(PermissionFlagsBits.SendVoiceMessages)
    )
      flags.remove("IS_VOICE_MESSAGE");

    const doWeHaveContent =
      content.length ||
      embeds.length ||
      attachments.length ||
      components.length;
    if (!doWeHaveContent)
      // nothing to see here, move along people
      // (likely removed content due to lack of perms, e.g. attach files)
      return;

    return await hook
      .send(
        flags.has("IS_COMPONENTS_V2")
          ? {
              components,
              threadId: thread?.id,
              username: isAutoMod
                ? this.guild.language.get("QUOTE_AUTOMOD_USERNAME", {
                    username,
                  })
                : username,
              avatarURL: isAutoMod
                ? constants.url.automodAvatar
                : this.system && this.guild
                  ? this.guild.iconURL({
                      size: 2048,
                      format: "png",
                    })
                  : (member ?? this.author).displayAvatarURL({
                      size: 2048,
                      format: "png",
                    }),
              allowedMentions: this.client.options.allowedMentions,
              files: attachments.map((data) =>
                // if we have components v2
                // we can't have voice messages
                // so no need to set duration/waveform here
                new MessageAttachment(data.attachment, data.name)
                  .setDescription(data.description)
                  .setSpoiler(data.spoiler)
              ),
              flags: flags.bitfield,
            }
          : {
              content: content.length ? content : null,
              username,
              avatarURL:
                this.system && this.guild
                  ? this.guild.iconURL({
                      size: 2048,
                      format: "png",
                    })
                  : (member ?? this.author).displayAvatarURL({
                      size: 2048,
                      format: "png",
                    }),
              embeds,
              files: attachments.map((data) =>
                new MessageAttachment(data.attachment, data.name)
                  .setDescription(data.description)
                  .setDuration(data.duration)
                  .setWaveform(data.waveform)
                  .setSpoiler(data.spoiler)
              ),
              allowedMentions: this.client.options.allowedMentions,
              threadId: thread?.id,
              components,
              flags: flags.bitfield,
            }
      )
      .catch(async (e: Error) => {
        if (
          e instanceof DiscordAPIError &&
          e.code == 50035 &&
          e.message.includes("Username cannot contain")
        ) {
          usernameOverride = username;
          const blockedUsername = regexes.blockedUsername.exec(e.message)?.[1];
          regexes.blockedUsername.lastIndex = 0;
          if (blockedUsername) {
            while (
              usernameOverride
                .toLowerCase()
                .includes(blockedUsername.toLowerCase())
            ) {
              const usernameIndex = usernameOverride
                .toLowerCase()
                .indexOf(blockedUsername.toLowerCase());
              const matchedUsername = usernameOverride.slice(
                usernameIndex,
                usernameIndex + blockedUsername.length
              );
              if (matchedUsername)
                usernameOverride = usernameOverride.replaceAll(
                  matchedUsername,
                  "[blocked]"
                );
            }
            return await this.webhookQuote(
              destination,
              quoter,
              webhook,
              thread,
              debug,
              usernameOverride
            );
          }
        }
        // this will ensure deleted webhooks are deleted
        // but also allow webhooks to be refreshed
        // even if the cached one still exists
        if (this.guild?.quoteHooks?.has(destination.id))
          this.guild?.quoteHooks.delete(destination.id);
        if (debug) debug.push(`Encountered error while sending, ${e.message}`);
        if (debug && quoter.isSuperuser() && e instanceof DiscordAPIError)
          debug.push(`\`\`\`${JSON.stringify(e.requestData.json)}\`\`\``);
        return await this.componentsQuote(destination, quoter, thread, debug);
      });
  }

  // hello there, story time
  // while working on this new style of quoting, I got locked out of my two Discord accounts
  // turns out, discord flagged @gaminggeek.dev as being a disposable email provider
  // and it was the most stressful 35 minutes of my life
  // god bless nepotism, otherwise it would've been longer
  // anyways, you probably don't care, but I wanted to immortalise this moment
  private async componentsQuote(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel,
    debug?: string[]
  ) {
    let components: BaseMessageComponentV2[] = [],
      attachments: RawAttachmentDataArray = [];

    if (quoter.hasExperiment("cv2_style_a", "quotes")) {
      const response = await this.componentsQuoteTreatment1(
        destination,
        quoter,
        thread
      );
      if (!response) return;
      components = response.components;
      attachments = response.attachments;
    } else if (quoter.hasExperiment("cv2_style_b", "quotes")) {
      const response = await this.componentsQuoteTreatment2(
        destination,
        quoter,
        thread
      );
      if (!response) return;
      components = response.components;
      attachments = response.attachments;
    } else if (quoter.hasExperiment("cv2_style_c", "quotes")) {
      const response = await this.componentsQuoteTreatment3(
        destination,
        quoter,
        thread
      );
      if (!response) return;
      components = response.components;
      attachments = response.attachments;
    } else if (quoter.hasExperiment("cv2_style_d", "quotes")) {
      const response = await this.componentsQuoteTreatment4(
        destination,
        quoter,
        thread
      );
      if (!response) return;
      components = response.components;
      attachments = response.attachments;
    } else if (quoter.hasExperiment("cv2_style_e", "quotes")) {
      const response = await this.componentsQuoteTreatment5(
        destination,
        quoter,
        thread
      );
      if (!response) return;
      components = response.components;
      attachments = response.attachments;
    }

    if (!components.length && !attachments.length) return; // something fucked up idk idc bruh moment

    // remove invalid file components
    components = components.filter(
      (c) =>
        !(c instanceof FileComponent) ||
        (c.file.url.startsWith("attachment://") &&
          attachments.find((a) => a.name == c.name))
    );
    for (const component of components) {
      if (component instanceof ContainerComponent)
        component.components = component.components.filter(
          (c) =>
            !(c instanceof FileComponent) ||
            (c.file.url.startsWith("attachment://") &&
              attachments.find((a) => a.name == c.name))
        );
    }

    if (thread)
      return await thread
        .send({
          components,
          files: attachments.map((data) =>
            new MessageAttachment(data.attachment, data.name)
              .setDescription(data.description)
              .setSpoiler(data.spoiler)
          ),
        })
        .catch(() => {});
    else if (destination instanceof Channel)
      return await destination.send({
        components,
        files: attachments.map((data) =>
          new MessageAttachment(data.attachment, data.name)
            .setDescription(data.description)
            .setSpoiler(data.spoiler)
        ),
      });
    else {
      const payload = MessagePayload.create(quoter, {
        components,
        files: attachments.map((data) =>
          new MessageAttachment(data.attachment, data.name)
            .setDescription(data.description)
            .setSpoiler(data.spoiler)
        ),
      }).resolveData();

      const { data, files } = (await payload.resolveFiles()) as {
        data: RawMessagePayloadData;
        files: HTTPAttachmentData[];
      };

      return await this.client.req
        .channels(destination.id)
        .messages.post({ data, files })
        .catch(() => {});
    }
  }

  // Treatment 1: Everything is a single container
  private async componentsQuoteTreatment1(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel
  ) {
    let snapshot: FireMessageSnapshot;
    if (
      this.reference?.type == Constants.MessageReferenceType.FORWARD &&
      this.messageSnapshots.size
    )
      snapshot = this.messageSnapshots.first();

    // makes it easier instead of doing
    // (snapshot ?? this) all the time
    const quoting = snapshot ?? this;

    const content = quoting.system
        ? await quoting.getSystemContent()
        : quoting.content,
      hasContent = !!content,
      isAutoMod = this.type == "AUTO_MODERATION_ACTION",
      hasMedia = quoting.attachments.some(isMediaAttachment),
      hasFile =
        quoting.attachments.size &&
        !quoting.attachments.every(isMediaAttachment),
      isComponentsV2 = quoting.flags.has("IS_COMPONENTS_V2"),
      legacyComponentsOnly = quoting.components.length && !isComponentsV2;
    const guild = (thread ?? destination).guild as FireGuild;
    const { language } = guild ?? quoter;
    let quoteFooter = language
      .get(
        this.channel != (thread ?? destination)
          ? this.guild && this.guild.id != guild?.id
            ? "QUOTE_COMPONENTS_FOOTER_ALL"
            : "QUOTE_COMPONENTS_FOOTER_SOME"
          : "QUOTE_COMPONENTS_FOOTER",
        {
          user: quoter.toString(),
          channel: this.isSavedToQuote
            ? this.savedQuoteData.name
            : (this.channel as FireTextChannel).name,
          guild: this.guild?.name ?? "Unknown",
        }
      )
      .trim();
    if (
      quoting.embeds.length == 1 &&
      (quoting.embeds.at(0).footer?.text || quoting.embeds.at(0).timestamp)
    )
      quoteFooter = `-# ${quoting.embeds.at(0).footer?.text ? `${quoting.embeds.at(0).footer?.text} • ` : ""}${quoting.embeds.at(0).timestamp ? `${Formatters.time(new Date(quoting.embeds.at(0).timestamp))} • ` : ""}${quoteFooter.slice(3)}`;

    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember) ??
      null;

    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;

    const useGuild =
      this.system &&
      this.guild &&
      this.reference?.guildId != this.guild.id &&
      !isAutoMod;
    const main = new ContainerComponent()
      .setColor(
        member?.displayColor ||
          (quoter instanceof FireMember ? quoter.displayColor : null)
      )
      .addComponents(
        new SectionComponent()
          .setComponents(
            new TextDisplayComponent({
              content: `## ${
                useGuild
                  ? this.guild?.name
                  : member
                    ? member.display.replaceAll("#0000", "")
                    : this.author.display.replaceAll("#0000", "")
              }${hasContent && content.length <= 2000 ? `\n${content}` : hasContent ? "" : `\n${quoteFooter}`}`,
            })
          )
          .setAccessory(
            new ThumbnailComponent().setMedia(
              useGuild
                ? this.guild.iconURL({
                    size: 2048,
                    format: "png",
                  })
                : isAutoMod
                  ? constants.url.automodAvatar
                  : (member ?? this.author).displayAvatarURL({
                      size: 2048,
                      format: "png",
                    })
            )
          )
      );
    const additionalContainers: ContainerComponent[] = [];

    const singleEmbedNoFields =
      quoting.embeds.length == 1 && !quoting.embeds.at(0).fields.length;
    const areEmbedsMediaGallery =
      quoting.embeds.length &&
      quoting.embeds.every(
        (embed) =>
          embed.url &&
          quoting.content.includes(new URL(embed.url).pathname) &&
          !!embed.image?.url
      );

    if (hasContent && content.length > 2000)
      main.addComponents(new TextDisplayComponent({ content }));
    if (singleEmbedNoFields) {
      const embed = quoting.embeds.at(0);
      const isVideoEmbed =
        // ignore html embedded videos from the likes of twitter
        !!embed.video?.url && embed.video.contentType != "text/html";
      if (embed.title)
        main.addComponents(
          new TextDisplayComponent({
            content: Formatters.bold(embed.title),
          })
        );
      if (embed.author?.name && embed.author.name != embed.description)
        main.addComponents(
          new TextDisplayComponent({
            content: Formatters.bold(embed.author.name),
          })
        );
      if (embed.description)
        main.addComponents(
          new TextDisplayComponent({
            content: embed.description,
          })
        );
      if (embed.image?.url && !areEmbedsMediaGallery)
        main.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.image.url)
          )
        );
      if (embed.thumbnail?.url && !embed.image && !isVideoEmbed)
        main.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.thumbnail.url)
          )
        );
      if (isVideoEmbed)
        main.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.video.url)
          )
        );
    }
    if (areEmbedsMediaGallery)
      main.addComponents(
        new MediaGalleryComponent().addItems(
          quoting.embeds.map((embed) =>
            new MediaGalleryItem().setMedia(embed.image.url)
          )
        )
      );
    if (isAutoMod) main.addComponents(this.getAutomodComponents(language));
    if (isComponentsV2) {
      for (const [index, component] of quoting.components.entries()) {
        if (component instanceof ContainerComponent && index == 0) {
          for (const child of component.components) main.addComponents(child);
        } else if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else main.addComponents(component);
      }
    }
    if (hasMedia && (canEmbed || canAttach) && !isComponentsV2)
      main.addComponents(
        new MediaGalleryComponent().addItems(
          quoting.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (hasFile && canAttach) {
      const tooLargeAttachments = quoting.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = quoting.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        main.addComponents(
          finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        main.addComponents(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }
    if (legacyComponentsOnly) main.addComponents(quoting.components);

    if (hasContent)
      main.addComponents(new TextDisplayComponent({ content: quoteFooter }));

    return {
      components: [main, ...additionalContainers],
      attachments,
    };
  }

  private getAutomodComponents(language: Language) {
    if (this.type != "AUTO_MODERATION_ACTION") return [];

    const embed = this.embeds[0];
    const components = [] as BaseMessageComponentV2[];

    const scenario = embed.fields.find((f) => f.name == "quarantine_event");
    if (scenario)
      components.push(
        new TextDisplayComponent({
          content: language.get(
            `QUOTE_AUTOMOD_SCENARIOS.${scenario.value}` as LanguageKeys
          ),
        })
      );
    else {
      // afaik blocking a message is the only one
      // that doesn't have the quarantine_event field
      const channelId = embed.fields.find((f) => f.name == "channel_id")?.value;
      const channel = channelId
        ? this.guild?.channels.cache.get(channelId)
        : null;
      if (channel)
        components.push(
          new TextDisplayComponent({
            content: language.get("QUOTE_AUTOMOD_SCENARIOS.message", {
              channel: channel.toString(),
            }),
          })
        );
    }

    const matchedContent = embed.fields.find(
      (f) => f.name == "keyword_matched_content"
    );
    components.push(
      new TextDisplayComponent({
        content: matchedContent
          ? embed.description.replace(
              matchedContent.value,
              Formatters.bold(matchedContent.value)
            )
          : embed.description,
      })
    );

    let subText = "";
    const keyword = embed.fields.find((f) => f.name == "keyword");
    if (keyword)
      subText += `-# ${language.get("QUOTE_AUTOMOD_KEYWORD", { keyword: Util.escapeMarkdown(keyword.value) })}\t`;
    const rule = embed.fields.find((f) => f.name == "rule_name");
    if (rule)
      subText += `${subText.length ? "" : "-# "}${language.get("QUOTE_AUTOMOD_RULE", { rule: rule.value })}\t`;
    const reason = embed.fields.find((f) => f.name == "quarantine_user");
    if (reason)
      subText += `${subText.length ? "" : "-# "}${language.get("QUOTE_AUTOMOD_REASON", { reason: reason.value })}`;

    if (subText.length)
      components.push(new TextDisplayComponent({ content: subText }));

    return components;
  }

  // Treatment 2: Nothing is a container unless originally a container
  private async componentsQuoteTreatment2(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel
  ) {
    const hasContent = !!this.content,
      hasMedia = this.attachments.some(isMediaAttachment),
      hasFile =
        this.attachments.size && !this.attachments.every(isMediaAttachment),
      isComponentsV2 = this.flags.has("IS_COMPONENTS_V2"),
      legacyComponentsOnly = this.components.length && !isComponentsV2,
      hasBotEmbed =
        this.author.bot &&
        this.embeds.some(
          (embed) => !embed.url || !this.content.includes(embed.url)
        );

    // TODO: handle hasBotEmbed properly, since we can't exactly quote that here
    // as components v2 prevents the use of standard fields (content, embeds etc.)
    if (hasBotEmbed) return null;

    const guild = (thread ?? destination).guild as FireGuild;
    const { language } = guild ?? quoter;
    const quoteFooter = language
      .get(
        this.channel != (thread ?? destination)
          ? this.guild && this.guild.id != guild?.id
            ? "QUOTE_COMPONENTS_FOOTER_ALL"
            : "QUOTE_COMPONENTS_FOOTER_SOME"
          : "QUOTE_COMPONENTS_FOOTER",
        {
          user: quoter.toString(),
          channel: this.isSavedToQuote
            ? this.savedQuoteData.name
            : (this.channel as FireTextChannel).name,
          guild: this.guild?.name ?? "Unknown",
        }
      )
      .trim();

    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember) ??
      null;

    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;

    const components = [
      new SectionComponent()
        .setComponents(
          new TextDisplayComponent({
            content: `## ${
              this.system &&
              this.guild &&
              this.reference?.guildId != this.guild.id
                ? this.guild?.name
                : member
                  ? member.display.replaceAll("#0000", "")
                  : this.author.display.replaceAll("#0000", "")
            }${hasContent && this.content.length <= 2000 ? `\n${this.content}` : hasContent ? "" : `\n${quoteFooter}`}`,
          })
        )
        .setAccessory(
          new ThumbnailComponent().setMedia(
            this.system && this.guild
              ? this.guild.iconURL({
                  size: 2048,
                  format: "png",
                })
              : (member ?? this.author).displayAvatarURL({
                  size: 2048,
                  format: "png",
                })
          )
        ),
    ] as BaseMessageComponentV2[];

    const additionalContainers: ContainerComponent[] = [];

    if (hasContent && this.content.length > 2000)
      components.push(new TextDisplayComponent({ content: this.content }));
    if (isComponentsV2) {
      for (const component of this.components.values()) {
        if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else components.push(component);
      }
    }
    if (hasMedia && (canEmbed || canAttach) && !isComponentsV2)
      components.push(
        new MediaGalleryComponent().addItems(
          this.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (hasFile && canAttach) {
      const tooLargeAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        components.push(
          ...finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        components.push(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }
    if (legacyComponentsOnly) components.push(...this.components);

    if (hasContent)
      components.push(new TextDisplayComponent({ content: quoteFooter }));

    return {
      components: [...components, ...additionalContainers],
      attachments,
    };
  }

  // Treatment 3: Quote info outside container, the rest inside
  private async componentsQuoteTreatment3(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel
  ) {
    const hasContent = !!this.content,
      hasMedia = this.attachments.some(isMediaAttachment),
      hasFile =
        this.attachments.size && !this.attachments.every(isMediaAttachment),
      isComponentsV2 = this.flags.has("IS_COMPONENTS_V2"),
      legacyComponentsOnly = this.components.length && !isComponentsV2,
      hasBotEmbed =
        this.author.bot &&
        this.embeds.some(
          (embed) => !embed.url || !this.content.includes(embed.url)
        );

    // TODO: handle hasBotEmbed properly, since we can't exactly quote that here
    // as components v2 prevents the use of standard fields (content, embeds etc.)
    if (hasBotEmbed) return null;

    const guild = (thread ?? destination).guild as FireGuild;
    const { language } = guild ?? quoter;
    const quoteFooter = language
      .get(
        this.channel != (thread ?? destination)
          ? this.guild && this.guild.id != guild?.id
            ? "QUOTE_COMPONENTS_FOOTER_ALL"
            : "QUOTE_COMPONENTS_FOOTER_SOME"
          : "QUOTE_COMPONENTS_FOOTER",
        {
          user: quoter.toString(),
          channel: this.isSavedToQuote
            ? this.savedQuoteData.name
            : (this.channel as FireTextChannel).name,
          guild: this.guild?.name ?? "Unknown",
        }
      )
      .trim();

    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember) ??
      null;

    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;

    const quoteInfo = new SectionComponent()
      .setComponents(
        new TextDisplayComponent({
          content: `## ${
            this.system &&
            this.guild &&
            this.reference?.guildId != this.guild.id
              ? this.guild?.name
              : member
                ? member.display.replaceAll("#0000", "")
                : this.author.display.replaceAll("#0000", "")
          }\n${quoteFooter}`,
        })
      )
      .setAccessory(
        new ThumbnailComponent().setMedia(
          this.system && this.guild
            ? this.guild.iconURL({
                size: 2048,
                format: "png",
              })
            : (member ?? this.author).displayAvatarURL({
                size: 2048,
                format: "png",
              })
        )
      );

    const main = new ContainerComponent().setColor(
      member?.displayColor ||
        (quoter instanceof FireMember ? quoter.displayColor : null)
    );
    const additionalContainers: ContainerComponent[] = [];

    if (hasContent)
      main.addComponents(new TextDisplayComponent({ content: this.content }));
    if (isComponentsV2) {
      for (const [index, component] of this.components.entries()) {
        if (component instanceof ContainerComponent && index == 0) {
          for (const child of component.components) main.addComponents(child);
        } else if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else main.addComponents(component);
      }
    }
    if (hasMedia && (canEmbed || canAttach) && !isComponentsV2)
      main.addComponents(
        new MediaGalleryComponent().addItems(
          this.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (hasFile && canAttach) {
      const tooLargeAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        main.addComponents(
          finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        main.addComponents(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }
    if (legacyComponentsOnly) main.addComponents(this.components);

    return {
      components: [quoteInfo, main, ...additionalContainers],
      attachments,
    };
  }

  // Treatment 4: Quote info in a container, the rest outside
  private async componentsQuoteTreatment4(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel
  ) {
    const hasContent = !!this.content,
      hasMedia = this.attachments.some(isMediaAttachment),
      hasFile =
        this.attachments.size && !this.attachments.every(isMediaAttachment),
      isComponentsV2 = this.flags.has("IS_COMPONENTS_V2"),
      legacyComponentsOnly = this.components.length && !isComponentsV2,
      hasBotEmbed =
        this.author.bot &&
        this.embeds.some(
          (embed) => !embed.url || !this.content.includes(embed.url)
        );

    // TODO: handle hasBotEmbed properly, since we can't exactly quote that here
    // as components v2 prevents the use of standard fields (content, embeds etc.)
    if (hasBotEmbed) return null;

    const guild = (thread ?? destination).guild as FireGuild;
    const { language } = guild ?? quoter;
    const quoteFooter = language
      .get(
        this.channel != (thread ?? destination)
          ? this.guild && this.guild.id != guild?.id
            ? "QUOTE_COMPONENTS_FOOTER_ALL"
            : "QUOTE_COMPONENTS_FOOTER_SOME"
          : "QUOTE_COMPONENTS_FOOTER",
        {
          user: quoter.toString(),
          channel: this.isSavedToQuote
            ? this.savedQuoteData.name
            : (this.channel as FireTextChannel).name,
          guild: this.guild?.name ?? "Unknown",
        }
      )
      .trim();

    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember) ??
      null;

    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;

    const main = new ContainerComponent()
      .setColor(
        member?.displayColor ||
          (quoter instanceof FireMember ? quoter.displayColor : null)
      )
      .addComponents(
        new SectionComponent()
          .setComponents(
            new TextDisplayComponent({
              content: `## ${
                this.system &&
                this.guild &&
                this.reference?.guildId != this.guild.id
                  ? this.guild?.name
                  : member
                    ? member.display.replaceAll("#0000", "")
                    : this.author.display.replaceAll("#0000", "")
              }\n${quoteFooter}`,
            })
          )
          .setAccessory(
            new ThumbnailComponent().setMedia(
              this.system && this.guild
                ? this.guild.iconURL({
                    size: 2048,
                    format: "png",
                  })
                : (member ?? this.author).displayAvatarURL({
                    size: 2048,
                    format: "png",
                  })
            )
          )
      );
    const components = [] as BaseMessageComponentV2[];

    const additionalContainers: ContainerComponent[] = [];

    if (hasContent && this.content.length > 2000)
      components.push(new TextDisplayComponent({ content: this.content }));
    if (isComponentsV2) {
      for (const component of this.components.values()) {
        if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else components.push(component);
      }
    }
    if (hasMedia && (canEmbed || canAttach) && !isComponentsV2)
      components.push(
        new MediaGalleryComponent().addItems(
          this.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (hasFile && canAttach) {
      const tooLargeAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        components.push(
          ...finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        components.push(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }
    if (legacyComponentsOnly) components.push(...this.components);

    return {
      components: [main, ...components, ...additionalContainers],
      attachments,
    };
  }

  // Treatment 5: Quote info in a container, the rest in a separate container
  private async componentsQuoteTreatment5(
    destination:
      | Exclude<GuildTextBasedChannel, ThreadChannel>
      | PartialQuoteDestination,
    quoter: FireMember | FireUser,
    thread?: ThreadChannel
  ) {
    const hasContent = !!this.content,
      hasMedia = this.attachments.some(isMediaAttachment),
      hasFile =
        this.attachments.size && !this.attachments.every(isMediaAttachment),
      isComponentsV2 = this.flags.has("IS_COMPONENTS_V2"),
      legacyComponentsOnly = this.components.length && !isComponentsV2,
      hasBotEmbed =
        this.author.bot &&
        this.embeds.some(
          (embed) => !embed.url || !this.content.includes(embed.url)
        );

    // TODO: handle hasBotEmbed properly, since we can't exactly quote that here
    // as components v2 prevents the use of standard fields (content, embeds etc.)
    if (hasBotEmbed) return null;

    const guild = (thread ?? destination).guild as FireGuild;
    const { language } = guild ?? quoter;
    const quoteFooter = language
      .get(
        this.channel != (thread ?? destination)
          ? this.guild && this.guild.id != guild?.id
            ? "QUOTE_COMPONENTS_FOOTER_ALL"
            : "QUOTE_COMPONENTS_FOOTER_SOME"
          : "QUOTE_COMPONENTS_FOOTER",
        {
          user: quoter.toString(),
          channel: this.isSavedToQuote
            ? this.savedQuoteData.name
            : (this.channel as FireTextChannel).name,
          guild: this.guild?.name ?? "Unknown",
        }
      )
      .trim();

    const member =
      this.member ??
      ((await this.guild?.members
        .fetch(this.author)
        .catch(() => null)) as FireMember) ??
      null;

    const attachments: RawAttachmentDataArray = [];

    const ATTACH_FILES = PermissionFlagsBits.AttachFiles,
      EMBED_LINKS = PermissionFlagsBits.EmbedLinks;
    const canAttach =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(ATTACH_FILES)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            ATTACH_FILES) ==
          ATTACH_FILES;
    const canEmbed =
      destination instanceof GuildChannel && quoter instanceof FireMember
        ? quoter.permissionsIn(destination).has(EMBED_LINKS)
        : (BigInt((destination as PartialQuoteDestination).permissions) &
            EMBED_LINKS) ==
          EMBED_LINKS;

    const quoteInfo = new ContainerComponent()
      .setColor(
        member?.displayColor ||
          (quoter instanceof FireMember ? quoter.displayColor : null)
      )
      .addComponents(
        new SectionComponent()
          .setComponents(
            new TextDisplayComponent({
              content: `## ${
                this.system &&
                this.guild &&
                this.reference?.guildId != this.guild.id
                  ? this.guild?.name
                  : member
                    ? member.display.replaceAll("#0000", "")
                    : this.author.display.replaceAll("#0000", "")
              }\n${quoteFooter}`,
            })
          )
          .setAccessory(
            new ThumbnailComponent().setMedia(
              this.system && this.guild
                ? this.guild.iconURL({
                    size: 2048,
                    format: "png",
                  })
                : (member ?? this.author).displayAvatarURL({
                    size: 2048,
                    format: "png",
                  })
            )
          )
      );
    const content = new ContainerComponent().setColor(
      member?.displayColor ||
        (quoter instanceof FireMember ? quoter.displayColor : null)
    );

    const additionalContainers: ContainerComponent[] = [];

    if (hasContent && this.content.length > 2000)
      content.addComponents(
        new TextDisplayComponent({ content: this.content })
      );
    if (isComponentsV2) {
      for (const [index, component] of this.components.entries()) {
        if (component instanceof ContainerComponent && index == 0) {
          for (const child of component.components)
            content.addComponents(child);
        } else if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else content.addComponents(component);
      }
    }
    if (hasMedia && (canEmbed || canAttach) && !isComponentsV2)
      content.addComponents(
        new MediaGalleryComponent().addItems(
          this.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (hasFile && canAttach) {
      const tooLargeAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        content.addComponents(
          finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        content.addComponents(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }
    if (legacyComponentsOnly) content.addComponents(this.components);

    return {
      components: [quoteInfo, content, ...additionalContainers],
      attachments,
    };
  }

  private isImageEmbed(embed: MessageEmbed) {
    let embedURL: URL, thumbURL: URL;
    try {
      embedURL = new URL(embed.url);
      thumbURL = new URL(embed.thumbnail.url);
    } catch {}
    return (
      !embed.title &&
      !embed.description &&
      !embed.timestamp &&
      !embed.color &&
      !embed.fields.length &&
      !embed.image &&
      !embed.author &&
      !embed.footer &&
      (embed.url == embed.thumbnail.url ||
        ((embedURL?.host == "imgur.com" || embedURL?.host == "i.imgur.com") &&
          thumbURL?.host == "i.imgur.com"))
    );
  }

  async star(
    messageReaction: MessageReaction,
    user: FireUser,
    action: "add" | "remove"
  ) {
    if (this.partial) await this.fetch().catch(() => {}); // needed to get initial reaction counts and author

    // same condition, checks if still partial
    if (this.partial) return;

    // we're no longer allowing bot messages to be starred
    // if they have embeds w/fields since we
    // can't use embeds with components v2
    if (this.author.bot && this.embeds.some((embed) => embed.fields.length))
      return;

    const starEmoji: string = this.guild.settings
      .get("starboard.emoji", "⭐")
      .trim();
    let stars = this.reactions.cache.get(starEmoji)?.count || 0;

    if (stars == 1 && (user.id == this.author.id || user.bot)) stars = 0;

    const starboard = this.guild.starboard;
    if (!starboard || this.channel.id == starboard.id) return;

    const limitedChannels = this.guild.settings.get<Snowflake[]>(
      "starboard.limitchannels",
      []
    );
    if (limitedChannels.length && !limitedChannels.includes(this.channel.id))
      return;
    if ("nsfw" in this.channel && this.channel.nsfw && !starboard.nsfw) return;

    if (!this.guild.starboardReactions)
      await this.guild.loadStarboardReactions();

    if (!this.guild.starboardReactions.has(this.id)) {
      const inserted = await this.client.db
        .query(
          "INSERT INTO starboard_reactions (gid, mid, reactions) VALUES ($1, $2, $3);",
          [this.guild.id, this.id, stars]
        )
        .catch(() => {});
      if (!inserted) return;
      else this.guild.starboardReactions.set(this.id, stars);
    } else {
      let cachedStars = this.guild.starboardReactions.get(this.id);
      if (action == "add" && user.id != this.author.id && !user.bot)
        cachedStars++;
      else if (action == "remove" && user.id != this.author.id && !user.bot)
        cachedStars--;
      // if this is false, we've (probably) drifted too much so we use the reaction count instead of the cached count
      if (
        (cachedStars > stars && cachedStars - stars >= 8) ||
        (stars > cachedStars && stars - cachedStars >= 8)
      )
        stars = cachedStars;
      // unchanged, don't do anything
      if (stars == this.guild.starboardReactions.get(this.id)) return;
      stars > 0
        ? this.guild.starboardReactions.set(this.id, stars)
        : this.guild.starboardReactions.delete(this.id);
      await this.client.db
        .query(
          stars > 0
            ? "UPDATE starboard_reactions SET reactions=$1 WHERE gid=$2 AND mid=$3"
            : "DELETE FROM starboard_reactions WHERE gid=$1 AND mid=$2;",
          stars > 0 ? [stars, this.guild.id, this.id] : [this.guild.id, this.id]
        )
        .catch(() => {});
    }

    const minimum = this.guild.settings.get<number>("starboard.minimum", 5);
    const emoji = messageReaction.emoji.toString();
    if (!this.guild.starboardMessages) await this.guild.loadStarboardMessages();
    if (stars >= minimum) {
      if (!this.starLock) this.starLock = new Semaphore(1);
      await this.starLock.acquire();
      if (stars != this.guild.starboardReactions.get(this.id)) {
        // Someone likely added/removed a reaction which would result in this method being called again
        // so we can return if it doesn't match
        this.starLock.release();
        return;
      }
      setTimeout(() => {
        this.starLock.release();
      }, 3500);
      // const [content, embed] = this.getStarboardMessage(
      //   emoji,
      //   this.guild.starboardReactions.get(this.id)
      // );
      if (this.guild.starboardMessages.has(this.id)) {
        const message = (await starboard.messages
          .fetch(this.guild.starboardMessages.get(this.id))
          .catch((e) => {
            if (e instanceof DiscordAPIError && e.code == 10008) {
              this.guild.starboardMessages.delete(this.id);
              this.client.db.query(
                "DELETE FROM starboard WHERE gid=$1 AND original=$2 AND board=$3;",
                [
                  this.guild.id,
                  this.id,
                  this.guild.starboardMessages.get(this.id),
                ]
              );
            }
          })) as FireMessage;
        if (message) {
          const [components, attachments] = await this.getStarboardContainer(
            emoji,
            this.guild.starboardReactions.get(this.id)
          );
          return await message
            // .edit({ content, embeds: [embed] })
            .edit({
              content: null,
              embeds: [],
              flags: MessageFlags.FLAGS.IS_COMPONENTS_V2,
              components,
              files: attachments.map((data) =>
                new MessageAttachment(data.attachment, data.name)
                  .setDescription(data.description)
                  .setSpoiler(data.spoiler)
              ),
            })
            .catch(() => {});
        }
      } else {
        const [components, attachments] = await this.getStarboardContainer(
          emoji,
          this.guild.starboardReactions.get(this.id)
        );
        const message = await starboard
          // .send({ content, embeds: [embed] })
          .send({
            components,
            files: attachments.map((data) =>
              new MessageAttachment(data.attachment, data.name)
                .setDescription(data.description)
                .setSpoiler(data.spoiler)
            ),
          })
          .catch(() => {});
        if (!message) return;
        this.guild.starboardMessages.set(this.id, message.id);
        await this.client.db
          .query(
            "INSERT INTO starboard (gid, original, board) VALUES ($1, $2, $3);",
            [this.guild.id, this.id, message.id]
          )
          .catch(() => {});
        return message;
      }
    } else if (this.guild.starboardMessages.has(this.id)) {
      if (!this.starLock) this.starLock = new Semaphore(1);
      await this.starLock.acquire();
      setTimeout(() => {
        this.starLock.release();
      }, 3500);
      const message = (await starboard.messages
        .fetch(this.guild.starboardMessages.get(this.id))
        .catch(() => {})) as FireMessage;
      if (!message) return;
      const deleted = await message.delete().catch(() => {});
      if (deleted)
        return await this.client.db
          .query("DELETE FROM starboard WHERE gid=$1 AND board=$2;", [
            this.guild.id,
            message.id,
          ])
          .catch(() => {});
    }
  }

  getStarboardMessage(emoji: string, stars: number): [string, MessageEmbed] {
    const embed = new MessageEmbed()
      .setTimestamp(this.createdTimestamp)
      .setAuthor({
        name: this.author.display,
        iconURL: (this.member ?? this.author).displayAvatarURL({
          size: 2048,
          format: "png",
          dynamic: true,
        }),
      })
      .setColor(this.member?.displayColor || "#FFFFFF")
      .setFooter({ text: this.id });
    if (this.content) embed.setDescription(this.content);
    if (this.embeds.length) {
      const first = this.embeds[0];
      if (!embed.description && first.description)
        embed.setDescription(first.description);
      if (
        this.isImageEmbed(first) &&
        this.content.trim() == first.thumbnail.url
      ) {
        embed.setImage(first.thumbnail.url);
        delete embed.description;
      } else if (first.image) embed.setImage(first.image.url);

      if (first.title) embed.setTitle(first.title);
      if (first.fields) embed.fields.push(...first.fields);
    } else if (this.attachments.size) {
      for (const [, attachment] of this.attachments) {
        if (
          imageExts.some((ext) =>
            attachment.name.toLowerCase().endsWith(ext)
          ) &&
          !embed.image // prevent setting if already set, should always use the first image attachment
        ) {
          embed.setImage(attachment.proxyURL);
          break;
        }

        if (
          videoExts.some((ext) => attachment.name.toLowerCase().endsWith(ext))
        ) {
          if (
            embed.fields.find(
              (field) =>
                field.name == "\u200b" &&
                field.value ==
                  this.guild.language.get("STARBOARD_CONTAINS_VIDEO")
            )
          )
            continue;
          else if (embed.length < 6000 && embed.fields.length < 25)
            embed.addFields({
              name: "\u200b",
              value: this.guild.language.get("STARBOARD_CONTAINS_VIDEO"),
            });
        }

        if (
          audioExts.some((ext) => attachment.name.toLowerCase().endsWith(ext))
        ) {
          if (
            embed.fields.find(
              (field) =>
                field.name == "\u200b" &&
                field.value ==
                  this.guild.language.get("STARBOARD_CONTAINS_AUDIO")
            )
          )
            continue;
          else if (embed.length < 6000 && embed.fields.length < 25)
            embed.addFields({
              name: "\u200b",
              value: this.guild.language.get("STARBOARD_CONTAINS_AUDIO"),
            });
        }
      }
    }

    if (
      embed.description &&
      !embed.fields.length &&
      embed.description.length < 1890
    )
      embed.setDescription(
        embed.description +
          `\n\n[${this.guild.language.get("STARBOARD_JUMP_TO")}](${this.url})`
      );
    else if (!embed.description && !embed.fields.length)
      embed.setDescription(
        `[${this.guild.language.get("STARBOARD_JUMP_TO")}](${this.url})`
      );
    else if (embed.length < 6000 && embed.fields.length < 25)
      embed.addFields({
        name: "\u200b",
        value: `[${this.guild.language.get("STARBOARD_JUMP_TO")}](${this.url})`,
      });
    return [`${emoji} **${stars}** | ${this.channel}`, embed];
  }

  async getStarboardContainer(
    emoji: string,
    stars: number
  ): Promise<[ContainerComponent[], RawAttachmentDataArray]> {
    const contentOnlyEmbedLink =
      this.embeds.length == 1 &&
      this.embeds.at(0).url &&
      // fuck you elon
      this.content.trim().replaceAll("twitter.com", "x.com") ==
        this.embeds.at(0).url.replaceAll("twitter.com", "x.com");

    const container = new ContainerComponent()
      .setColor(this.member?.displayColor || "#FFFFFF")
      .addComponents(
        new SectionComponent()
          .setComponents(
            new TextDisplayComponent({
              content: `## ${(this.member ?? this.author).display}${contentOnlyEmbedLink ? `\n${this.channel}\n${this.content}` : `\n${this.channel}`}`,
            })
          )
          .setAccessory(
            new ThumbnailComponent().setMedia(
              (this.member ?? this.author).displayAvatarURL({
                size: 2048,
                format: "png",
                dynamic: true,
              })
            )
          )
      );
    const additionalContainers: ContainerComponent[] = [];
    const attachments: RawAttachmentDataArray = [];

    const singleEmbedNoFields =
      this.embeds.length == 1 && !this.embeds.at(0).fields.length;
    const areEmbedsMediaGallery =
      this.embeds.length &&
      this.embeds.every(
        (embed) =>
          embed.url &&
          this.content.includes(new URL(embed.url).pathname) &&
          !!embed.image?.url
      );

    if (this.content && !contentOnlyEmbedLink)
      container.addComponents(
        new TextDisplayComponent({ content: this.content })
      );
    const isComponentsV2 = this.flags.has("IS_COMPONENTS_V2");
    if (isComponentsV2) {
      for (const [index, component] of this.components.entries()) {
        if (component instanceof ContainerComponent && index == 0) {
          for (const child of component.components)
            container.addComponents(child);
        } else if (component instanceof ContainerComponent)
          additionalContainers.push(component);
        else container.addComponents(component);
      }
    }

    if (singleEmbedNoFields) {
      const embed = this.embeds.at(0);
      const isVideoEmbed =
        // ignore html embedded videos from the likes of twitter
        !!embed.video?.url && embed.video.contentType != "text/html";
      if (embed.title)
        container.addComponents(
          new TextDisplayComponent({
            content: Formatters.bold(embed.title),
          })
        );
      if (embed.author?.name && embed.author.name != embed.description)
        container.addComponents(
          new TextDisplayComponent({
            content: Formatters.bold(embed.author.name),
          })
        );
      if (embed.description)
        container.addComponents(
          new TextDisplayComponent({
            content: embed.description,
          })
        );
      if (embed.image?.url && !areEmbedsMediaGallery)
        container.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.image.url)
          )
        );
      if (embed.thumbnail?.url && !embed.image && !isVideoEmbed)
        container.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.thumbnail.url)
          )
        );
      if (isVideoEmbed)
        container.addComponents(
          new MediaGalleryComponent().addItems(
            new MediaGalleryItem().setMedia(embed.video.url)
          )
        );
    }
    if (areEmbedsMediaGallery)
      container.addComponents(
        new MediaGalleryComponent().addItems(
          this.embeds.map((embed) =>
            new MediaGalleryItem().setMedia(embed.image.url)
          )
        )
      );
    if (this.attachments.some(isMediaAttachment) && !isComponentsV2)
      container.addComponents(
        new MediaGalleryComponent().addItems(
          this.attachments
            .filter(isMediaAttachment)
            .map((attachment) =>
              new MediaGalleryItem()
                .setMedia(attachment.url)
                .setDescription(attachment.description)
                .setSpoiler(attachment.spoiler)
            )
        )
      );
    if (this.attachments.some((attachment) => !isMediaAttachment(attachment))) {
      const tooLargeAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size > EIGHT_MIB);

      const finalAttachments = this.attachments
        .filter((attachment) => !isMediaAttachment(attachment))
        .filter((a) => a.size <= EIGHT_MIB);

      const info = finalAttachments.map((attach) => ({
        name: attach.name,
        description: attach.description,
        spoiler: attach.spoiler,
      })) as RawAttachmentDataArray;
      const attachReqs = await Promise.all(
        finalAttachments.map((attachment) =>
          centra(attachment.url)
            .header("User-Agent", this.client.manager.ua)
            .send()
            .catch(() => {})
        )
      ).catch(() => []);
      for (const [index, req] of attachReqs.entries()) {
        if (req && req.statusCode == 200)
          attachments.push({
            attachment: req.body,
            name: info[index].name,
            description: info[index].description,
            spoiler: info[index].spoiler,
          });
      }

      if (finalAttachments.size)
        container.addComponents(
          finalAttachments.map((attachment) =>
            new FileComponent()
              .setFile(attachment.name)
              .setSpoiler(attachment.spoiler)
          )
        );
      if (tooLargeAttachments.size)
        container.addComponents(
          new TextDisplayComponent({
            content: tooLargeAttachments.map((attach) => attach.url).join("\n"),
          })
        );
    }

    const legacyComponentsOnly = this.components.length && !isComponentsV2;
    if (legacyComponentsOnly) container.addComponents(this.components);

    container.addComponents(
      new MessageActionRow().addComponents(
        new MessageButton()
          .setStyle(MessageButtonStyles.SECONDARY)
          .setEmoji(emoji)
          .setLabel(stars.toLocaleString())
          .setDisabled(true)
          .setCustomId("lol"),
        new MessageButton()
          .setStyle(MessageButtonStyles.LINK)
          .setLabel(this.guild.language.get("STARBOARD_JUMP_TO"))
          .setURL(this.url)
      )
    );

    if (
      this.embeds.length == 1 &&
      (this.embeds.at(0).footer?.text || this.embeds.at(0).timestamp)
    )
      container.addComponents(
        new TextDisplayComponent({
          content: `-# ${this.embeds.at(0).footer?.text ? `${this.embeds.at(0).footer?.text} • ` : ""}${this.embeds.at(0).timestamp ? `${Formatters.time(new Date(this.embeds.at(0).timestamp))} • ` : `${Formatters.time(this.createdAt)} • `} ${this.id}`,
        })
      );
    else
      container.addComponents(
        new TextDisplayComponent({
          content: `-# ${Formatters.time(this.createdAt)} • ${this.id}`,
        })
      );

    return [[container, ...additionalContainers], attachments];
  }

  async runAntiFilters() {
    if (!this.guild || this.author.bot || this.type == "AUTO_MODERATION_ACTION")
      return;
    if (!this.member || this.member.partial)
      await this.guild.members.fetch(this.author.id).catch(() => {});
    if (!this.member) return; // if we still don't have access to member, just ignore

    if (
      this.guild.settings.get<boolean>("mod.antieveryone", false) &&
      (this.content?.includes("@everyone") ||
        this.content?.includes("@here")) &&
      !this.member.permissions.has(PermissionFlagsBits.MentionEveryone)
    )
      return await this.delete({
        reason: this.guild.language.get("ANTI_DELETE_REASON_EVERYONE"),
      }).catch(() => {});

    if (
      this.guild.settings.get<boolean>("mod.antizws", false) &&
      // some emojis use \u200d (e.g. trans flag) so we replace all unicode emoji before checking for zero width characters
      regexes.zws.test(this.content.replaceAll(regexes.unicodeEmoji, "")) &&
      !this.member.isModerator()
    ) {
      regexes.zws.lastIndex = 0;
      return await this.delete({
        reason: this.guild.language.get("ANTI_DELETE_REASON_ZWS"),
      }).catch(() => {});
    }
    regexes.zws.lastIndex = 0;

    if (
      this.guild.settings.get<boolean>("mod.antispoilers", false) &&
      regexes.spoilerAbuse.test(this.content) &&
      !this.member.isModerator()
    ) {
      regexes.spoilerAbuse.lastIndex = 0;
      return await this.delete({
        reason: this.guild.language.get("ANTI_DELETE_REASON_SPOILER"),
      }).catch(() => {});
    }
    regexes.spoilerAbuse.lastIndex = 0;
  }

  async runPhishFilters() {
    if (
      !this.guild ||
      this.author?.bot ||
      this.webhookId ||
      this.author.system ||
      !this.guild?.hasExperiment("steam_nitro_autoban", "guild") ||
      !this.guild?.hasExperiment("steam_nitro_autoban_no_msg", "guild")
    )
      return;
    if (
      (this.editedTimestamp &&
        this.editedTimestamp - this.createdTimestamp > 60000) || // ignore edits older than 1 minute
      +new Date() - this.createdTimestamp > 604_800_000 // ignore msgs older than 7 days
    )
      return;
    const toSanitize = (
      this.content + (this.embeds.map((e) => e.description).join(" ") ?? "")
    )
      .toLowerCase()
      .replace(/\s/gim, "")
      .replace(regexes.zws, "");
    const sanitized = this.client.util.sanitizer(toSanitize, toSanitize);
    const logPhish = async (match?: string) => {
      let embedsHaste: { url: string; raw: string };
      if (this.embeds.length)
        embedsHaste = await this.client.util.haste(
          JSON.stringify(this.embeds.map((e) => e.toJSON())),
          "embeds.json",
          undefined,
          true,
          true
        );
      const URLs = [];
      try {
        let urlMatch: RegExpExecArray;
        while ((urlMatch = regexes.URL.exec(this.content)))
          if (urlMatch?.length) URLs.push(urlMatch[0]);
      } catch {}
      let linkHaste: { url: string; raw: string };
      if (URLs.length)
        linkHaste = await this.client.util.haste(
          JSON.stringify(URLs),
          "links.json",
          undefined,
          true,
          true
        );
      this.client.manager.writeToInflux([
        {
          measurement: "phishing",
          tags: {
            user_id: this.author.id,
            guild_id: this.guild.id,
            cluster: this.client.manager.id.toString(),
            shard: this.guild.shardId.toString(),
          },
          fields: {
            guild: `${this.guild?.name} (${this.guild?.id})`,
            user: `${this.author} (${this.author.id})`,
            match,
            content: this.content,
            embeds: embedsHaste?.url,
            embeds_raw: embedsHaste?.raw,
            links: linkHaste?.url,
            links_raw: linkHaste?.raw,
            nonce: this.nonce ?? "none",
          },
        },
      ]);
    };
    const triggerWarning = async () => {
      await logPhish("No Nonce");
      const updatesChannel = this.guild.publicUpdatesChannel;
      if (!updatesChannel) return; // no updates channel, no warning
      const embed = new MessageEmbed()
        .setColor(this.member.displayColor || "#FFFFFF")
        .setAuthor({
          name: this.author.toString(),
          iconURL: (this.member ?? this.author).displayAvatarURL({
            format: "png",
            dynamic: true,
            size: 2048,
          }),
        })
        .setTitle("Suspicious Message")
        .setURL(this.url)
        .setDescription(this.content)
        .addFields({
          name: "Why?",
          value: `This message was sent with no "nonce" which is used for message deduplication by Discord's official clients.
The lack of this is a sign that this message may have been sent automatically by a poorly made script.`,
        })
        .setFooter({ text: this.author.id });
      return await updatesChannel.send({ embeds: [embed] }).catch(() => {});
    };
    const triggerFilter = async (match?: string) => {
      await logPhish(match);
      if (process.env.NODE_ENV == "development")
        return await this.reply("triggered steam/nitro phishing detection");
      if (!this.nonce)
        return await this.member
          ?.bean(
            match ? `Phishing Links (Triggered by ${match})` : "Phishing links",
            this.guild.members.me as FireMember,
            null,
            7,
            this.guild?.hasExperiment("steam_nitro_autoban", "guild")
              ? (this.channel as FireTextChannel)
              : undefined
          )
          .then((result) => {
            if (
              result instanceof FireMessage &&
              result.guild?.members.me
                ?.permissionsIn(this.channel as FireTextChannel)
                ?.has(PermissionFlagsBits.AddReactions)
            )
              result.react("🎣").catch(() => {});
          });
      else
        return await this.member
          ?.yeet(
            match ? `Phishing Links (Triggered by ${match})` : "Phishing links",
            this.guild.members.me as FireMember,
            this.guild?.hasExperiment("steam_nitro_autoban", "guild")
              ? (this.channel as FireTextChannel)
              : undefined,
            false
          )
          .then((result) => {
            this.delete({
              reason: match
                ? `Phishing Links (Triggered by ${match})`
                : "Phishing links",
            }).catch(() => {});
            if (
              result instanceof FireMessage &&
              result.guild?.members.me
                ?.permissionsIn(this.channel as FireTextChannel)
                ?.has("ADD_REACTIONS")
            )
              result.react("🎣").catch(() => {});
          });
    };
    if (
      sanitized.includes("@everyone") &&
      (sanitized.includes("nitro") ||
        sanitized.includes("cs:go") ||
        sanitized.includes("tradeoffer") ||
        sanitized.includes("partner"))
    )
      return await triggerFilter("Common Words");
    else if (
      sanitized.includes("steam") &&
      sanitized.includes("http") &&
      (sanitized.includes("tradeoffer") ||
        sanitized.includes("partner") ||
        sanitized.includes("cs:go"))
    )
      return await triggerFilter("CS:GO Trade/Partner Link");
    else if (
      sanitized.includes("nitro") &&
      sanitized.includes("steam") &&
      sanitized.includes("http")
    )
      return await triggerFilter("Nitro/Steam Link");
    else if (
      sanitized.includes("nitro") &&
      sanitized.includes("distributiоn") &&
      sanitized.includes("free")
    )
      return await triggerFilter("Free Nitro Link");
    // else if (
    //   lowerContent.includes("discord") &&
    //   lowerContent.includes("steam") &&
    //   lowerContent.includes("http")
    // )
    //   return await triggerFilter("Discord/Steam Link");
    else if (
      (sanitized.includes("csgo") || sanitized.includes("cs:go")) &&
      sanitized.includes("skin") &&
      sanitized.includes("http")
    )
      return await triggerFilter("CS:GO Skin");
    else if (
      sanitized.includes("nitro") &&
      sanitized.includes("gift") &&
      sanitized.includes(".ru")
    )
      return await triggerFilter(".ru Nitro Gift Link");
    // else if (
    //   lowerContent.includes("leaving") &&
    //   lowerContent.includes("fucking") &&
    //   lowerContent.includes("game")
    // )
    //   return await triggerFilter('"Rage Quit"');
    // else if (
    //   lowerContent.includes("gift") &&
    //   lowerContent.includes("http") &&
    //   lowerContent.includes("@everyone")
    // )
    //   return await triggerFilter("@everyone Mention w/Gift Link");
    else if (
      sanitized.includes("gift") &&
      sanitized.includes("http") &&
      sanitized.includes("bro")
    )
      // copilot generated this and I can't stop laughing at it
      return await triggerFilter("Bro Mention w/Gift Link");
    else if (
      sanitized.includes("gift") &&
      sanitized.includes("http") &&
      sanitized.includes("foryou")
    )
      return await triggerFilter("gift 4 you bro");
    else if (sanitized.includes("airdrop") && sanitized.includes("nitro"))
      return await triggerFilter("Nitro Airdrop");
    else if (sanitized.includes("/n@") && sanitized.includes("nitro"))
      return await triggerFilter("Epic Newline Fail");
    else if (
      sanitized.includes("distribution") &&
      sanitized.includes("nitro") &&
      sanitized.includes("steam")
    )
      return await triggerFilter("Nitro/Steam Link");
    else if (
      sanitized.includes("dis") &&
      sanitized.includes(".gift") &&
      !sanitized.includes("discord.gift")
    )
      return await triggerFilter("Fake gift link");
    else if (
      sanitized.includes("dis") &&
      sanitized.includes(".gift") &&
      sanitized.includes("who is")
    )
      return await triggerFilter("Fake gift link");
    else if (
      sanitized.includes("steamgift50$") &&
      ((sanitized.includes("[steam") && sanitized.includes("http")) ||
        (sanitized.includes("[http") && sanitized.includes("steam")))
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$fromsteam") &&
      ((sanitized.includes("[steam") && sanitized.includes("http")) ||
        (sanitized.includes("[http") && sanitized.includes("steam")))
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$gift") &&
      ((sanitized.includes("[steam") && sanitized.includes("http")) ||
        (sanitized.includes("[http") && sanitized.includes("steam")))
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("freegift") &&
      ((sanitized.includes("[steam") && sanitized.includes("http")) ||
        (sanitized.includes("[http") && sanitized.includes("steam")))
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("steamwintergiveaway") &&
      ((sanitized.includes("[steam") && sanitized.includes("http")) ||
        sanitized.includes("[http"))
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$gift") &&
      sanitized.includes("http") &&
      sanitized.includes("ste")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$gift") &&
      sanitized.includes("http") &&
      sanitized.includes("steam") &&
      sanitized.includes("winter")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$gift") &&
      sanitized.includes("http") &&
      sanitized.includes("steam") &&
      sanitized.includes("ticket")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$steamgift") &&
      sanitized.includes("http") &&
      sanitized.includes("activation")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$steamgift") &&
      sanitized.includes("http") &&
      sanitized.includes(".to")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$steamgift") &&
      sanitized.includes("http") &&
      sanitized.includes("comm")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("steamgivesapersonalgift-") &&
      sanitized.includes("http")
    )
      return await triggerFilter("Fake steam gift link");
    else if (sanitized.includes("giftfromsteam") && sanitized.includes("http"))
      return await triggerFilter("Fake steam gift link");
    else if (sanitized.includes("giftforsteam") && sanitized.includes("http"))
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("$") &&
      sanitized.includes("steamgift") &&
      sanitized.includes("[steam") &&
      sanitized.includes("http")
    )
      return await triggerFilter("Fake steam gift link");
    else if (
      sanitized.includes("steamgift") &&
      sanitized.includes("$-steamcommunity.com")
    )
      // this isn't even phishing
      // idk what the point is
      // but it's spam & almost certainly a compromised account
      // so we yeet 'em anyways so they can't try any actual phishing
      return await triggerFilter(
        "Real steam link that just redirects to the homepage for some reason ?????????"
      );
    // else if (
    //   lowerContent.includes("test") &&
    //   lowerContent.includes("game") &&
    //   !lowerContent.includes("http") &&
    //   lowerContent.includes("password")
    // )
    //   return await triggerFilter("Try my game scam");
    // else if (
    //   lowerContent.includes("bro") &&
    //   lowerContent.includes("game") &&
    //   lowerContent.includes("test")
    // )
    //   return await triggerFilter("Try my game scam");
    // else if (
    //   lowerContent.includes("game") &&
    //   lowerContent.includes("test") &&
    //   lowerContent.includes(".rar")
    // )
    //   return await triggerFilter("Try my game scam");
    // else if (
    //   lowerContent.includes("game") &&
    //   lowerContent.includes("test") &&
    //   lowerContent.includes(".exe")
    // )
    //   return await triggerFilter("Try my game scam");
    else if (
      this.embeds.some(
        (embed) =>
          embed.title.includes("Mr. Beast") &&
          embed.description.includes("$") &&
          embed.description.includes("promo")
      )
    )
      return await triggerFilter("Mr. Beast Scam Link");
    // always keep this last
    else if (
      sanitized.includes("http") &&
      !this.nonce &&
      this.type != "AUTO_MODERATION_ACTION"
    )
      return await triggerWarning();
  }
}

// @ts-ignore (why this is needed? no clue)
Structures.extend("Message", () => FireMessage);
