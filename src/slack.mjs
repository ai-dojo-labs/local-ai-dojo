import { getConfig, normalizeSlackChannelName } from "./env.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Slack mrkdwn treats &, < and > as control characters; escape dynamic text so error
// messages like "<module>" or "a & b" render literally instead of breaking the message.
export function escapeSlackText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatRiyadhTime(iso = null) {
  const date = iso ? new Date(iso) : new Date();
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Riyadh",
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function createSlackService({ db, fetchImpl = globalThis.fetch } = {}) {
  async function slackApi(method, { token, params = null, body = null } = {}) {
    let url = `https://slack.com/api/${method}`;
    const opts = {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10000),
    };
    if (params) {
      const qs = new URLSearchParams(params);
      url += `?${qs.toString()}`;
    }
    if (body) {
      opts.headers["Content-Type"] = "application/json; charset=utf-8";
      opts.body = JSON.stringify(body);
    }
    // Retry Slack rate limits (HTTP 429, honouring Retry-After) and transient network/5xx errors.
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(10000) });
      } catch (err) {
        if (attempt < 2) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw err;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const retryAfter = Number(res.headers?.get?.("retry-after")) || attempt + 1;
        await sleep(Math.min(retryAfter, 30) * 1000);
        continue;
      }
      if (!res.ok) {
        throw new Error(`Slack HTTP ${res.status} on ${method}`);
      }
      return res.json();
    }
  }

  async function findChannelByName(token, channelName) {
    let cursor = "";
    for (let page = 0; page < 10; page += 1) {
      const params = {
        types: "public_channel",
        exclude_archived: "true",
        limit: "200",
      };
      if (cursor) params.cursor = cursor;
      const res = await slackApi("conversations.list", { token, params });
      if (!res.ok) {
        return { ok: false, error: res.error || "conversations_list_failed" };
      }
      const match = (res.channels || []).find(
        (c) => String(c.name || "").toLowerCase() === channelName
      );
      if (match) {
        return { ok: true, channel: match };
      }
      cursor = res.response_metadata?.next_cursor || "";
      if (!cursor) break;
    }
    return { ok: true, channel: null };
  }

  async function ensureTrainingChannel({ botToken = null, channelName = null } = {}) {
    const cfg = getConfig();
    const token = (botToken ?? cfg.slackBotToken).trim();
    const targetName = normalizeSlackChannelName(channelName ?? cfg.slackChannel);

    if (!token) {
      return {
        ok: false,
        channelName: targetName,
        error: "SLACK_BOT_TOKEN is not configured",
      };
    }

    const auth = await slackApi("auth.test", { token });
    if (!auth.ok) {
      return {
        ok: false,
        channelName: targetName,
        error: `Slack auth.test failed: ${auth.error || "invalid_auth"}`,
      };
    }

    const found = await findChannelByName(token, targetName);
    if (!found.ok) {
      return {
        ok: false,
        channelName: targetName,
        team: auth.team,
        bot: auth.user,
        error: `Could not list Slack channels (${found.error}). Ensure bot scopes include channels:read.`,
      };
    }

    let channel = found.channel;
    let created = false;
    if (!channel) {
      const createRes = await slackApi("conversations.create", {
        token,
        body: { name: targetName, is_private: false },
      });
      if (createRes.ok && createRes.channel) {
        channel = createRes.channel;
        created = true;
      } else if (createRes.error === "name_taken") {
        const retry = await findChannelByName(token, targetName);
        channel = retry.channel || null;
      } else {
        return {
          ok: false,
          channelName: targetName,
          team: auth.team,
          bot: auth.user,
          error: `Could not create #${targetName} (${createRes.error || "unknown"}). Ensure bot scope includes channels:manage.`,
        };
      }
    }

    if (!channel?.id) {
      return {
        ok: false,
        channelName: targetName,
        error: `Channel #${targetName} not found or could not be created`,
      };
    }

    if (!channel.is_private && !channel.is_member) {
      await slackApi("conversations.join", { token, body: { channel: channel.id } }).catch(() => null);
    }

    await slackApi("conversations.setTopic", {
      token,
      body: {
        channel: channel.id,
        topic: `AI Training Center — RTX 3060 Queue, Runs & Benchmarks (${getConfig().dashboardUrl || "http://127.0.0.1:4700"})`,
      },
    }).catch(() => null);

    if (db) {
      db.setSetting("slack_channel_id", channel.id);
      db.setSetting("slack_channel_name", channel.name || targetName);
      if (auth.team) db.setSetting("slack_team", auth.team);
    }

    return {
      ok: true,
      created,
      channelId: channel.id,
      channelName: channel.name || targetName,
      team: auth.team || null,
      bot: auth.user || null,
    };
  }

  function buildMessage(eventType, payload = {}) {
    const cfg = getConfig();
    const dashboardUrl = cfg.dashboardUrl || `http://${cfg.host}:${cfg.port}`;
    const projectLabel = escapeSlackText(payload.projectName || payload.projectId || "System");
    const stamp = formatRiyadhTime();
    const dryTag = payload.dryRun ? "[DRY RUN] " : "";

    const titles = {
      job_started: `:rocket: Training Started — ${projectLabel}`,
      job_succeeded: payload.promoted
        ? `:trophy: Training Promoted — ${projectLabel}`
        : `:white_check_mark: Training Complete — ${projectLabel}`,
      job_skipped: `:fast_forward: Training Skipped (Insufficient New Data) — ${projectLabel}`,
      job_failed: `:rotating_light: Training Failed — ${projectLabel}`,
      job_cancelled: `:stop_sign: Training Cancelled — ${projectLabel}`,
      research_digest: `:mag: ${escapeSlackText(payload.title || "Daily Research & Data Curation")}`,
      eval_review: `:bar_chart: ${escapeSlackText(payload.title || `Post-Training Benchmark Review — ${projectLabel}`)}`,
      system_alert: escapeSlackText(payload.title || "System alert"),
      test: `:test_tube: AI Training Center Connected (#${cfg.slackChannel})`,
    };
    const header = `${dryTag}${titles[eventType] || `AI Training Center — ${eventType}`}`;

    const fields = [];
    if (payload.projectId) {
      fields.push({ type: "mrkdwn", text: `*Project:*\n${projectLabel} (\`${payload.projectId}\`)` });
    }
    if (payload.jobId) {
      fields.push({ type: "mrkdwn", text: `*Job / Mode:*\n\`${payload.jobId}\` (${payload.mode || "train"})` });
    }
    if (payload.modelName) {
      fields.push({
        type: "mrkdwn",
        text: `*Candidate Model:*\n\`${payload.modelName}\`${payload.promoted ? " *(PROMOTED)*" : ""}`,
      });
    }
    if (payload.championAfter || payload.championBefore) {
      const before = escapeSlackText(payload.championBefore || "-");
      const after = escapeSlackText(payload.championAfter || "");
      const text =
        after && after !== before
          ? `*Champion:*\n${before} → *${after}*`
          : eventType === "job_succeeded"
            ? `*Champion:*\n${before} (kept)`
            : `*Current Champion:*\n${before}`;
      fields.push({ type: "mrkdwn", text });
    }
    if (payload.durationMin !== undefined) {
      fields.push({ type: "mrkdwn", text: `*Duration:*\n${payload.durationMin} min` });
    }
    if (payload.datasetSummary) {
      fields.push({ type: "mrkdwn", text: `*Dataset:*\n${escapeSlackText(payload.datasetSummary)}` });
    }

    const blocks = [
      {
        type: "header",
        text: { type: "plain_text", text: header.replace(/:[a-z0-9_+-]+:\s*/g, "").slice(0, 150) },
      },
    ];
    if (fields.length > 0) {
      blocks.push({ type: "section", fields: fields.slice(0, 10) });
    }
    if (payload.benchmarkSummary) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `*Benchmark Summary:*\n${payload.benchmarkSummary}` },
      });
    }
    if (payload.summary) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `*Summary:*\n${escapeSlackText(payload.summary).slice(0, 1500)}` },
      });
    }
    if (payload.details) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: escapeSlackText(String(payload.details)).slice(0, 2600) },
      });
    }
    if (payload.errorMessage) {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Error:*\n\`\`\`${escapeSlackText(String(payload.errorMessage).replace(/`{3,}/g, "'''").slice(0, 1200))}\`\`\``,
        },
      });
    }
    if (payload.note) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: String(payload.note) },
      });
    }
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `AI Training Center • ${stamp} (Riyadh) • <${dashboardUrl}|Open Dashboard>`,
        },
      ],
    });

    return {
      text: `${header}${payload.benchmarkSummary ? ` — ${payload.benchmarkSummary}` : ""}`,
      blocks,
    };
  }

  async function postWebhook(webhookUrl, msg, record) {
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(10000),
      });
      const bodyText = await res.text().catch(() => "");
      if (!res.ok) {
        record("failed", { channel: "webhook", errorMessage: `HTTP ${res.status}: ${bodyText}` });
        return { ok: false, error: `Webhook HTTP ${res.status}` };
      }
      record("sent", { channel: "webhook", response: { body: bodyText } });
      return { ok: true, channel: "webhook" };
    } catch (err) {
      const errMsg = err?.message || String(err);
      record("failed", { channel: "webhook", errorMessage: errMsg });
      return { ok: false, error: errMsg };
    }
  }

  async function notifyEvent(eventType, payload = {}) {
    const cfg = getConfig();
    if (eventType === "job_skipped" && !cfg.slackNotifySkipped && !payload.forceNotify) {
      return { ok: true, skipped: true, reason: "notify_skipped_disabled" };
    }

    const msg = buildMessage(eventType, payload);
    const cachedChannelId = db ? db.getSetting("slack_channel_id", null) : null;
    const channelTarget = cachedChannelId || `#${cfg.slackChannel}`;

    const record = (status, extra = {}) => {
      if (!db) return;
      db.insertNotification({
        jobId: payload.jobId || null,
        projectId: payload.projectId || null,
        eventType,
        channel: extra.channel || `#${cfg.slackChannel}`,
        status,
        response: extra.response || null,
        errorMessage: extra.errorMessage || null,
      });
    };

    try {
      if (cfg.slackBotToken) {
        let postRes = await slackApi("chat.postMessage", {
          token: cfg.slackBotToken,
          body: {
            channel: channelTarget,
            text: msg.text,
            blocks: msg.blocks,
            unfurl_links: false,
          },
        });

        if (
          !postRes.ok &&
          ["channel_not_found", "not_in_channel"].includes(String(postRes.error || ""))
        ) {
          const ensured = await ensureTrainingChannel({
            botToken: cfg.slackBotToken,
            channelName: cfg.slackChannel,
          });
          if (ensured.ok && ensured.channelId) {
            postRes = await slackApi("chat.postMessage", {
              token: cfg.slackBotToken,
              body: {
                channel: ensured.channelId,
                text: msg.text,
                blocks: msg.blocks,
                unfurl_links: false,
              },
            });
          }
        }

        if (!postRes.ok) {
          record("failed", { errorMessage: postRes.error || "chat_post_failed", response: postRes });
          if (!cfg.slackWebhookUrl) {
            return { ok: false, error: postRes.error || "chat_post_failed" };
          }
          // Bot path broken (e.g. token revoked) — fall through to the webhook so the alert still lands.
          const viaWebhook = await postWebhook(cfg.slackWebhookUrl, msg, record);
          return { ...viaWebhook, fallbackFrom: postRes.error || "chat_post_failed" };
        }

        record("sent", {
          channel: `#${cfg.slackChannel}`,
          response: { channel: postRes.channel, ts: postRes.ts },
        });
        return { ok: true, channel: postRes.channel, ts: postRes.ts };
      }

      if (cfg.slackWebhookUrl) {
        return await postWebhook(cfg.slackWebhookUrl, msg, record);
      }

      record("skipped_unconfigured", { errorMessage: "No SLACK_BOT_TOKEN or SLACK_WEBHOOK_URL configured" });
      return { ok: false, unconfigured: true, error: "Slack is not configured yet" };
    } catch (err) {
      const errMsg = err?.message || String(err);
      record("failed", { errorMessage: errMsg });
      return { ok: false, error: errMsg };
    }
  }

  function getStatus() {
    const cfg = getConfig();
    return {
      configured: Boolean(cfg.slackBotToken || cfg.slackWebhookUrl),
      mode: cfg.slackBotToken ? "bot" : cfg.slackWebhookUrl ? "webhook" : "unconfigured",
      channelName: cfg.slackChannel,
      channelId: db ? db.getSetting("slack_channel_id", null) : null,
      team: db ? db.getSetting("slack_team", null) : null,
      notifySkipped: cfg.slackNotifySkipped,
    };
  }

  return {
    ensureTrainingChannel,
    notifyEvent,
    getStatus,
    buildMessage,
  };
}
