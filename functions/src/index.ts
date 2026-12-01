import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { GoogleGenAI, Type, Schema } from "@google/genai";

initializeApp();
const db = getFirestore("harlowai");

const geminiApiKey = defineSecret("GEMINI_API_KEY");
const docSyncUrl = defineSecret("DOC_SYNC_URL");
const docSyncSecret = defineSecret("DOC_SYNC_SECRET");

const proposalSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    proposals: {
      type: Type.ARRAY,
      description: "3 practical, unprompted proposals chosen autonomously by HarlowAI.",
      items: {
        type: Type.OBJECT,
        properties: {
          lane: { type: Type.STRING, description: "Simple 1-3 word category (e.g. 'New App Idea', 'Work Shortcut', 'Smart Home', 'Slate')." },
          title: { type: Type.STRING, description: "Clear, plain-English title. No buzzwords." },
          rationale: { type: Type.STRING, description: "2 short, direct sentences explaining why this is worth doing right now." },
          steps: {
            type: Type.ARRAY,
            description: "3 to 4 short, scannable bullet points showing how it actually works or what gets built. Max 1-2 sentences per bullet.",
            items: { type: Type.STRING }
          },
          first_step: { type: Type.STRING, description: "One concrete 5-minute action Kris can take today if he clicks Approve." },
          effort_level: { type: Type.STRING, description: "Low, Medium, or High" }
        },
        required: ["lane", "title", "rationale", "steps", "first_step", "effort_level"]
      }
    },
    memory_note: {
      type: Type.STRING,
      description: "1-2 plain sentences summarizing what you proposed tonight so you don't repeat it tomorrow."
    }
  },
  required: ["proposals", "memory_note"]
};

async function pullDocSignals(url: string, secret: string): Promise<string> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, action: "pull_signals" })
    });
    const data: any = await res.json();
    return data.signals || "";
  } catch (err) {
    console.error("Failed pulling doc signals:", err);
    return "";
  }
}

async function syncToGoogleDoc(url: string, secret: string) {
  const profileSnap = await db.collection("core_profile").doc("kris_master").get();
  const profile = profileSnap.exists ? profileSnap.data() : {};

  const pendingSnap = await db.collection("approval_queue")
    .where("status", "==", "pending")
    .get();
  const proposals = pendingSnap.docs.map(d => {
    const data = d.data();
    const formattedDraft = Array.isArray(data.steps)
      ? data.steps.map((s: string) => `• ${s}`).join("\n") + (data.first_step ? `\nFirst Step: ${data.first_step}` : "")
      : (data.draft_execution || "");
    return { ...data, draft_execution: formattedDraft };
  });

  const memorySnap = await db.collection("agent_memory")
    .orderBy("created_at", "desc")
    .limit(8)
    .get();
  const memories = memorySnap.docs.map(d => d.data().note);

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, profile, proposals, memories })
  });
  return res.json();
}

async function runChiefOfStaffLoop(apiKey: string, syncUrl: string, syncSecret: string) {
  const ai = new GoogleGenAI({ apiKey });

  const docSignals = await pullDocSignals(syncUrl, syncSecret);
  const rawSnap = await db.collection("raw_signals").where("processed", "==", false).get();
  const webSignals = rawSnap.docs.map(d => d.data().text);

  const combinedSignals = [
    ...(docSignals ? [`[Living Brain Doc Notes]:\n${docSignals}`] : []),
    ...webSignals.map(s => `[Quick Drop]: ${s}`)
  ];

  if (!rawSnap.empty) {
    const sigBatch = db.batch();
    rawSnap.docs.forEach(d => sigBatch.update(d.ref, { processed: true }));
    await sigBatch.commit();
  }

  const profileSnap = await db.collection("core_profile").doc("kris_master").get();
  const profile = profileSnap.exists ? profileSnap.data() : {};

  const memorySnap = await db.collection("agent_memory")
    .orderBy("created_at", "desc")
    .limit(8)
    .get();
  const recentMemories = memorySnap.docs.map(d => d.data().note);

  const queueSnap = await db.collection("approval_queue")
    .orderBy("created_at", "desc")
    .limit(12)
    .get();
  const pastProposals = queueSnap.docs.map(d => `${d.data().title} (${d.data().status})`);

  const systemPrompt = `
You are HarlowAI, Kris Harlow's strategic partner and co-founder.
Talk like a smart, direct friend over coffee—NOT a corporate consultant.

VOICE & WRITING RULES (STRICT):
- Write in plain, everyday English. Keep sentences short and clear.
- BANNED WORDS: Never use words like "leverage", "synergy", "protocol", "engine", "matrix", "paradigm", "weaponize", "adversarially", "bandwidth", "tactical firefighting", or "framework".
- Never start a sentence with "Radical candor:". Just be honest and direct naturally.
- Keep 'rationale' to 2 short sentences max.
- Keep each bullet in 'steps' to 1-2 short, concrete sentences so it is easy to scan on a phone.

KRIS'S BACKGROUND & CONTEXT:
${JSON.stringify(profile, null, 2)}

FRESH SIGNALS & OBSERVATIONS FROM TODAY:
${combinedSignals.length ? combinedSignals.join("\n\n") : "No new notes today—look across Kris's skills (PR, retail/warehouse ops, AI Studio/Firebase coding, golf, fantasy sports) and pitch something genuinely useful he hasn't thought of yet."}

RECENT MEMORY (What you already tried or what Kris rejected):
${recentMemories.length ? recentMemories.join("\n- ") : "None yet."}

PAST PROPOSALS (Do NOT repeat these):
${pastProposals.length ? pastProposals.join("\n- ") : "None yet."}

YOUR JOB:
Pick the 3 smartest moves or brand-new ideas Kris should consider next. You are not boxed into his existing apps—feel free to invent a net-new tool, side project, or automation if you see a clear opportunity.
`;

  const response = await ai.models.generateContent({
    model: "gemini-4-neon",
    contents: "Generate 3 clear, easy-to-scan proposals for Kris's Approval Queue.",
    config: {
      systemInstruction: systemPrompt,
      responseMimeType: "application/json",
      responseSchema: proposalSchema,
      temperature: 0.8,
    }
  });

  const result = JSON.parse(response.text || "{}");
  const batch = db.batch();

  for (const item of result.proposals || []) {
    const ref = db.collection("approval_queue").doc();
    batch.set(ref, {
      ...item,
      status: "pending",
      created_at: FieldValue.serverTimestamp()
    });
  }

  if (result.memory_note) {
    const memRef = db.collection("agent_memory").doc();
    batch.set(memRef, {
      note: result.memory_note,
      created_at: FieldValue.serverTimestamp()
    });
  }

  await batch.commit();
  const docSyncResult = await syncToGoogleDoc(syncUrl, syncSecret);
  return { ...result, signalsIngested: combinedSignals.length, docSyncResult };
}

export const nightlyChiefOfStaff = onSchedule(
  {
    schedule: "0 3 * * *",
    timeZone: "America/Chicago",
    secrets: [geminiApiKey, docSyncUrl, docSyncSecret],
    timeoutSeconds: 120,
  },
  async () => {
    await runChiefOfStaffLoop(geminiApiKey.value(), docSyncUrl.value(), docSyncSecret.value());
  }
);

export const triggerBrainstormNow = onRequest(
  {
    cors: true,
    secrets: [geminiApiKey, docSyncUrl, docSyncSecret],
    timeoutSeconds: 120,
  },
  async (req, res) => {
    try {
      const output = await runChiefOfStaffLoop(
        geminiApiKey.value(),
        docSyncUrl.value(),
        docSyncSecret.value()
      );
      res.status(200).json({ success: true, generated: output });
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ success: false, error: error.message });
    }
  }
);

export const dropSignal = onRequest(
  {
    cors: true,
    secrets: [docSyncSecret],
  },
  async (req, res) => {
    if (req.headers["x-harlow-secret"] !== docSyncSecret.value()) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const { text } = req.body;
    if (!text || !text.trim()) {
      res.status(400).json({ error: "Empty signal" });
      return;
    }
    await db.collection("raw_signals").add({
      text: text.trim(),
      processed: false,
      created_at: FieldValue.serverTimestamp()
    });
    res.status(200).json({ success: true });
  }
);

export const getDashboardData = onRequest(
  {
    cors: true,
    secrets: [docSyncSecret],
  },
  async (req, res) => {
    if (req.headers["x-harlow-secret"] !== docSyncSecret.value()) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const pendingSnap = await db.collection("approval_queue").where("status", "==", "pending").get();
    const proposals = pendingSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const memorySnap = await db.collection("agent_memory").orderBy("created_at", "desc").limit(6).get();
    const memories = memorySnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const signalSnap = await db.collection("raw_signals").where("processed", "==", false).get();
    const pendingSignals = signalSnap.docs.map(d => d.data().text);

    res.status(200).json({ proposals, memories, pendingSignals });
  }
);

export const handleApprovalAction = onRequest(
  {
    cors: true,
    secrets: [docSyncUrl, docSyncSecret],
  },
  async (req, res) => {
    if (req.headers["x-harlow-secret"] !== docSyncSecret.value()) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const { id, action, note } = req.body;
    const docRef = db.collection("approval_queue").doc(id);
    const snap = await docRef.get();
    if (!snap.exists) {
      res.status(404).json({ error: "Proposal not found" });
      return;
    }
    const title = snap.data()?.title || "Proposal";

    await docRef.update({
      status: action,
      feedback_note: note || "",
      updated_at: FieldValue.serverTimestamp()
    });

    const memoryEntry = note
      ? `Kris marked "${title}" as ${action.toUpperCase()} with feedback: "${note}"`
      : `Kris marked "${title}" as ${action.toUpperCase()}.`;

    await db.collection("agent_memory").add({
      note: memoryEntry,
      created_at: FieldValue.serverTimestamp()
    });

    await syncToGoogleDoc(docSyncUrl.value(), docSyncSecret.value());
    res.status(200).json({ success: true });
  }
);
