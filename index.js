// index.js — Slack modal -> Jira (create + assign + transition + attach + DM + Done notifier)
require('dotenv').config();
const { App } = require('@slack/bolt');
const axios = require('axios');
const FormData = require('form-data');

// ------------ Slack (Socket Mode) ------------
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,          // xoxb-...
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  appToken: process.env.SLACK_APP_TOKEN,       // xapp-... (Socket Mode)
  socketMode: true,
});

// ------------ Jira client (with safe base URL) ------------
const rawBase = (process.env.JIRA_BASE_URL || '').trim().replace(/\/+$/, '');
if (!/^https?:\/\//i.test(rawBase)) {
  throw new Error(`JIRA_BASE_URL is invalid or missing. Got: "${process.env.JIRA_BASE_URL}"`);
}
console.log('Jira base URL:', rawBase);

const jira = axios.create({
  baseURL: rawBase,
  auth: { username: process.env.JIRA_EMAIL, password: process.env.JIRA_API_TOKEN },
  headers: { Accept: 'application/json' },
});

// ------------ Helpers ------------
const adfDoc = (...paras) => ({
  version: 1,
  type: 'doc',
  content: paras
    .filter(p => p && String(p).length > 0)
    .map(p => ({ type: 'paragraph', content: [{ type: 'text', text: String(p) }] })),
});

async function createJiraIssue({ summary, description, labels }) {
  const res = await jira.post('/rest/api/3/issue', {
    fields: {
      project:   { key: (process.env.JIRA_PROJECT_KEY || '').trim() },
      issuetype: { name: (process.env.JIRA_ISSUE_TYPE || 'Task').trim() },
      summary,
      description, // ADF
      labels: (process.env.JIRA_LABELS || '')
        .split(',').map(s => s.trim()).filter(Boolean).concat(labels || []),
    },
  });
  return res.data; // { id, key, self }
}

async function assignIssue(issueKey, accountId) {
  if (!accountId) return;
  await jira.put(`/rest/api/3/issue/${issueKey}/assignee`, { accountId });
  console.log(`Assigned ${issueKey} to accountId ${accountId}`);
}

async function getTransitions(issueKey) {
  const res = await jira.get(`/rest/api/3/issue/${issueKey}/transitions`);
  return res.data.transitions || [];
}

async function transitionIssue(issueKey, targetName = 'In Progress') {
  const transitions = await getTransitions(issueKey);
  const t = transitions.find(tr => tr.name.toLowerCase() === targetName.toLowerCase());
  if (!t) {
    console.warn(`Transition "${targetName}" not available for ${issueKey}. Available: ${transitions.map(tr => tr.name).join(', ')}`);
    return;
  }
  await jira.post(`/rest/api/3/issue/${issueKey}/transitions`, { transition: { id: t.id } });
  console.log(`Transitioned ${issueKey} -> ${t.name}`);
}

async function attachBufferToJira(issueKey, buffer, filename) {
  const form = new FormData();
  form.append('file', buffer, { filename });

  await axios.post(
    `${rawBase}/rest/api/3/issue/${issueKey}/attachments`,
    form,
    {
      auth: { username: process.env.JIRA_EMAIL, password: process.env.JIRA_API_TOKEN },
      headers: { ...form.getHeaders(), 'X-Atlassian-Token': 'no-check' },
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    }
  );
  console.log(`Attached ${filename} to ${issueKey}`);
}

// --- Slack name helper (needs users:read) ---
async function slackDisplayName(client, userId) {
  try {
    const res = await client.users.info({ user: userId });
    const u = res.user || {};
    return (u.profile && (u.profile.display_name || u.profile.real_name)) || u.real_name || userId;
  } catch {
    return userId; // fallback to ID
  }
}

// --- Watch map + status polling -> DM when Done (stores userId, not channel) ---
const watch = new Map(); // issueKey -> { userId }

async function getIssueStatus(issueKey) {
  const res = await jira.get(`/rest/api/3/issue/${issueKey}`, { params: { fields: 'status' } });
  const st = res.data.fields.status || {};
  return { name: st.name || '', category: (st.statusCategory && st.statusCategory.key) || '' };
}

const POLL_MS = 60000; // 1 minute
setInterval(async () => {
  for (const [key, info] of Array.from(watch.entries())) {
    try {
      const st = await getIssueStatus(key);
      if (st.category === 'done' || /done|resolved|closed/i.test(st.name)) {
        // Open a DM now (requires im:write)
        const open = await app.client.conversations.open({
          token: process.env.SLACK_BOT_TOKEN,
          users: info.userId,
        });
        const dmChannel = open.channel.id;

        await app.client.chat.postMessage({
          token: process.env.SLACK_BOT_TOKEN,
          channel: dmChannel,
          text: `✅ *${key}* is Done: ${rawBase}/browse/${key}`,
        });
        watch.delete(key);
      }
    } catch (e) {
      console.error('Status poll error', key, e.response?.status, e.response?.data || e.message);
    }
  }
}, POLL_MS);

// ------------ Open the modal ------------
app.shortcut('submit_request', async ({ shortcut, ack, client }) => {
  try {
    console.log('Shortcut fired:', shortcut.callback_id, 'by', shortcut.user.id);
    await ack(); // ack fast

    await client.views.open({
      trigger_id: shortcut.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'submit_request_view',
        title:  { type: 'plain_text', text: 'Submit Template Request' }, // < 25 chars
        submit: { type: 'plain_text', text: 'Submit' },
        close:  { type: 'plain_text', text: 'Close' },
        blocks: [
          // Issue category
          {
            type: 'input',
            block_id: 'category',
            label: { type: 'plain_text', text: 'Issue category' },
            element: {
              type: 'static_select',
              action_id: 'category',
              placeholder: { type: 'plain_text', text: 'Select a type' },
              options: [
                { text: { type: 'plain_text', text: 'Template Request' }, value: 'template_request' },
                { text: { type: 'plain_text', text: 'Other' }, value: 'other' },
              ],
            },
          },
          // Product
          {
            type: 'input',
            block_id: 'title',
            label: { type: 'plain_text', text: 'What kind of product is it?' },
            element: {
              type: 'plain_text_input',
              action_id: 'title',
              placeholder: { type: 'plain_text', text: 'e.g., business cards, flyers, packaging' },
            },
          },
          // Description
          {
            type: 'input',
            block_id: 'description',
            label: { type: 'plain_text', text: 'Description' },
            element: {
              type: 'plain_text_input',
              action_id: 'description',
              multiline: true,
              placeholder: { type: 'plain_text', text: 'Add as much information as possible' },
            },
          },
          // Supplier link
          {
            type: 'input',
            block_id: 'link',
            optional: true,
            label: { type: 'plain_text', text: "Link to supplier's website (optional)" },
            element: {
              type: 'url_text_input',
              action_id: 'link',
              placeholder: { type: 'plain_text', text: 'Enter a URL' },
            },
          },
          // Large file link
          {
            type: 'input',
            block_id: 'large_file_link',
            optional: true,
            label: { type: 'plain_text', text: 'Large file link (>50MB)' },
            element: {
              type: 'url_text_input',
              action_id: 'large_file_link',
              placeholder: { type: 'plain_text', text: 'Paste Drive/Dropbox/SharePoint link' },
            },
          },
          // Uploads
          {
            type: 'input',
            block_id: 'files_block',
            optional: true,
            label: { type: 'plain_text', text: 'Screenshot or supporting docs' },
            element: {
              type: 'file_input',
              action_id: 'files_input',
              filetypes: ['png', 'jpg', 'jpeg', 'pdf'],
              max_files: 5,
            },
          },
        ],
      },
    });
    console.log('views.open sent');
  } catch (err) {
    console.error('Shortcut error:', err.data || err);
  }
});

// ------------ Submit -> create, assign, transition, attach, DM, watch ------------
app.view('submit_request_view', async ({ ack, body, client }) => {
  // Success view immediately
  await ack({
    response_action: 'update',
    view: {
      type: 'modal',
      title: { type: 'plain_text', text: 'All set!' },
      close:  { type: 'plain_text', text: 'Close' },
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '✅ Request received.' } }],
    },
  });

  try {
    // Collect values
    const v        = body.view.state.values;
    const category = v.category?.category?.selected_option?.value || '';
    const product  = v.title?.title?.value?.trim() || '';
    const desc     = v.description?.description?.value?.trim() || '';
    const supplier = v.link?.link?.value?.trim() || '';
    const bigLink  = v.large_file_link?.large_file_link?.value?.trim() || '';
    const files    = v.files_block?.files_input?.files || [];
    const userId   = body.user?.id || 'unknown';

    // Use submitter's display name
    const requesterName = await slackDisplayName(client, userId);

    // Build Jira fields
    const summary = product || 'Template request';
    const descriptionADF = adfDoc(
      `Submitted by: ${requesterName}`,
      `Category: ${category}`,
      supplier ? `Supplier: ${supplier}` : '',
      bigLink  ? `Large file: ${bigLink}` : '',
      '',
      'Description:',
      desc || '(none)'
    );

    // Create issue
    const created = await createJiraIssue({
      summary,
      description: descriptionADF,
      labels: ['slack-form'],
    });
    console.log(`Jira issue created: ${created.key}  ${rawBase}/browse/${created.key}`);

    // Assign to Rafael — uses .env if set, otherwise your provided ID
    const assigneeId = ((process.env.JIRA_ASSIGNEE_ACCOUNT_ID || '625ec2563b1ee3006b198360')).trim();
    if (assigneeId) {
      try {
        await assignIssue(created.key, assigneeId);
      } catch (e) {
        console.error('Assign FAILED:', e.response?.data || e.message);
      }
    }

    // Move to "In Progress"
    try {
      await transitionIssue(created.key, 'In Progress');
    } catch (e) {
      console.error('Transition FAILED:', e.response?.data || e.message);
    }

    // Attach uploaded Slack files
    for (const f of files) {
      try {
        const dl = await axios.get(f.url_private_download, {
          responseType: 'arraybuffer',
          headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
        });
        await attachBufferToJira(created.key, Buffer.from(dl.data), f.name);
      } catch (e) {
        console.error(`Attach failed for ${f.name}:`, e.response?.data || e.message);
      }
    }

    // Always watch for Done (even if immediate DM fails)
    watch.set(created.key, { userId });

    // Optional immediate DM with the link (works after adding im:write)
    try {
      const open = await client.conversations.open({ users: userId });
      await client.chat.postMessage({
        channel: open.channel.id,
        text: `Created *${created.key}*: ${rawBase}/browse/${created.key}`,
      });
    } catch (e) {
      console.error('DM failed (will still notify on Done):', e.data || e.message);
    }

  } catch (e) {
    console.error('Jira create issue FAILED:', e.response?.data || e.message || e);
  }
});

app.error((err) => console.error('Bolt error:', err));

(async () => {
  await app.start();
  console.log('⚡️ Slack Request Form app is running.');
})();
