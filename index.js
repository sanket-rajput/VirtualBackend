import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import fetch from "node-fetch";
import fs from "fs/promises";
import fsSync from "fs";
import { execFile } from "child_process";

dotenv.config();

const app = express();
app.use(express.json({ limit: "20mb" }));
app.use(cors());

const port = process.env.PORT || 3000;

// -------------------- CONFIG --------------------
const RAG_URL = process.env.RAG_URL || "https://virtualrag.onrender.com/ask";
const RAG_TIMEOUT_MS = Number(process.env.RAG_TIMEOUT_MS || 45000);

// BEST male neural voice (Edge)
const TTS_VOICE = process.env.TTS_VOICE || "en-IN-PrabhatNeural";
// Other good male voices you can try:
// "en-US-GuyNeural", "en-GB-RyanNeural", "en-AU-WilliamNeural"

const TTS_TIMEOUT_MS = Number(process.env.TTS_TIMEOUT_MS || 60000);

// Python command (windows + linux safe)
const PYTHON_CMD = process.env.PYTHON_CMD || "python"; // set to "python3" on linux if needed

// Ensure audios folder exists
if (!fsSync.existsSync("audios")) fsSync.mkdirSync("audios");

// -------------------- HELPERS --------------------
const fileToBase64 = async (file) => {
  const data = await fs.readFile(file);
  return data.toString("base64");
};

const fixIncPronunciation = (text) =>
  (text || "")
    .replace(/\bInC\b/g, "I N C")
    .replace(/\bINC\b/g, "I N C")
    .replace(/\binc\b/g, "I N C");

// ---------- SSML Pause Engine ----------
const textToSSML = (text) => {
  const cleaned = (text || "")
    .replace(/\s+/g, " ")
    .trim();

  return `
<speak>
${cleaned
  .replace(/\./g, '. <break time="450ms"/>')
  .replace(/,/g, ', <break time="200ms"/>')
  .replace(/\?/g, '? <break time="550ms"/>')
  .replace(/!/g, '! <break time="550ms"/>')}
</speak>`;
};

const isGreeting = (msg) => {
  const m = (msg || "").trim().toLowerCase();
  return ["hi", "hey", "hello", "hii", "yo", "sup", "good morning", "good evening", "good afternoon"].includes(m);
};

const cleanupOldFiles = async (currentIndex) => {
  try {
    const files = await fs.readdir("audios");
    for (const file of files) {
      const match = file.match(/message_(\d+)_/);
      if (match && parseInt(match[1]) < currentIndex - 3) {
        await fs.unlink(`audios/${file}`).catch(() => {});
      }
    }
  } catch {
    // silent
  }
};

const execFileAsync = (cmd, args, timeout = 60000) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message || "").toString()));
      resolve(stdout?.toString?.() || "");
    });
  });

// -------------------- TTS (Edge Neural via Python edge-tts) --------------------
// Generates MP3 directly. No ffmpeg required.
// Lipsync is returned empty for now (you can add later).
const generateAudioAndLipsync = async (text, index = 0) => {
  const timestamp = Date.now();
  const mp3Path = `audios/message_${index}_${timestamp}.mp3`;

  console.log(`🎤 Generating audio (edge-tts) for request #${index}...`);

  try {
    let processedText = fixIncPronunciation(text)
      .replace(/’/g, "'")
      .replace(/‘/g, "'")
      .replace(/“/g, '"')
      .replace(/”/g, '"')
      .replace(/\s+/g, " ")
      .trim();

    // keep it safe/short
    if (processedText.length > 1200) {
      processedText = processedText.slice(0, 1190) + "...";
      console.log(`⚠️ TTS text truncated to ${processedText.length} chars`);
    }

    // edge-tts CLI (python -m edge_tts ...)
    const ssmlText = textToSSML(processedText);
    const ssmlFile = `audios/temp_${index}.xml`;
    await fs.writeFile(ssmlFile, ssmlText);

    await execFileAsync(
      PYTHON_CMD,
      [
        "-m",
        "edge_tts",
        "--voice",
        TTS_VOICE,
        "--file",
        ssmlFile,
        "--write-media",
        mp3Path,
      ],
      TTS_TIMEOUT_MS
    );

    await fs.unlink(ssmlFile).catch(() => {});

    const base64Audio = await fileToBase64(mp3Path);

    // cleanup quickly
    setTimeout(async () => {
      await fs.unlink(mp3Path).catch(() => {});
    }, 3000);

    return { base64Audio, mouthCues: [] };
  } catch (err) {
    console.error(`❌ Audio generation error:`, err.message);
    await fs.unlink(mp3Path).catch(() => {});
    throw err;
  }
};

let requestCounter = 0;

// -------------------------
//  MAIN ROUTE
// -------------------------
app.post("/chat", async (req, res) => {
  const currentRequest = ++requestCounter;
  console.log(`\n📨 Request #${currentRequest} received`);

  try {
    const userMessage = (req.body.message || "").trim();
    const textOnly = !!req.body.textOnly;

    if (!userMessage) {
      return res.status(400).json({
        error: "Message is required",
        messages: [
          {
            text: "Please provide a message.",
            audio: "",
            lipsync: [],
            animation: "Idle",
            facialExpression: "default",
          },
        ],
      });
    }

    console.log(`❓ Question: "${userMessage}" | Text-Only: ${textOnly}`);

    // greeting shortcut (avoids rag call)
    if (isGreeting(userMessage)) {
      const answerText =
        "Hi! 👋 I can help with InC events, rules, dates, registration, eligibility, and participation.";

      if (textOnly) {
        return res.json({
          messages: [
            { text: answerText, audio: "", lipsync: [], animation: "Idle", facialExpression: "smile" },
          ],
        });
      }

      try {
        const { base64Audio, mouthCues } = await generateAudioAndLipsync(answerText, currentRequest);
        return res.json({
          messages: [
            { text: answerText, audio: base64Audio, lipsync: mouthCues, animation: "Talking_1", facialExpression: "smile" },
          ],
        });
      } catch {
        return res.json({
          messages: [
            { text: answerText, audio: "", lipsync: [], animation: "Idle", facialExpression: "smile" },
          ],
        });
      }
    }

    // ---- Call RAG ----
    let answerText = "";
    try {
      console.log(`🔍 Calling RAG API... timeout=${RAG_TIMEOUT_MS}ms`);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), RAG_TIMEOUT_MS);

      const ragRes = await fetch(
        `${RAG_URL}?q=${encodeURIComponent(userMessage)}`,
        {
          method: "GET",
          signal: controller.signal,
        }
      );

      clearTimeout(timeout);

      if (!ragRes.ok) {
        const errorText = await ragRes.text().catch(() => "Unknown error");
        console.error(`⚠️ RAG API returned ${ragRes.status}: ${errorText}`);
        throw new Error(`RAG API error: ${ragRes.status}`);
      }

      const ragData = await ragRes.json();
      answerText = (ragData.answer || ragData.response || "").trim();
      if (!answerText) throw new Error("Empty response from RAG");

      console.log(`✅ RAG response received (${answerText.length} chars)`);
    } catch (e) {
      console.error(`❌ RAG Error: ${e.message}`);
      answerText = "I’m having trouble reaching my knowledge base right now. Please try again in a moment.";
    }

    // ---- Return text-only if requested ----
    if (textOnly) {
      return res.json({
        messages: [
          { text: answerText, audio: "", lipsync: [], animation: "Idle", facialExpression: "smile" },
        ],
      });
    }

    // ---- TTS ----
    try {
      console.log(`🎵 Generating audio...`);
      const { base64Audio, mouthCues } = await generateAudioAndLipsync(answerText, currentRequest);

      res.json({
        messages: [
          { text: answerText, audio: base64Audio, lipsync: mouthCues, animation: "Talking_1", facialExpression: "smile" },
        ],
      });
    } catch (ttsErr) {
      console.error("⚠️ TTS failed, returning text-only:", ttsErr.message);
      res.json({
        messages: [
          { text: answerText, audio: "", lipsync: [], animation: "Idle", facialExpression: "smile" },
        ],
      });
    }

    cleanupOldFiles(currentRequest).catch(() => {});
  } catch (err) {
    console.error(`❌ Fatal error in request:`, err);
    res.status(500).json({
      messages: [
        { text: "I'm sorry, I hit a technical error. Please try again.", audio: "", lipsync: [], animation: "Idle", facialExpression: "sad" },
      ],
    });
  }
});

// Audio-only (no RAG)
app.post("/audio", async (req, res) => {
  const currentRequest = ++requestCounter;
  console.log(`\n🎵 Audio-only request #${currentRequest}`);

  try {
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Text is required" });

    const { base64Audio, mouthCues } = await generateAudioAndLipsync(text, currentRequest);

    res.json({
      audio: base64Audio,
      lipsync: mouthCues,
      animation: "Talking_1",
      facialExpression: "smile",
    });

    cleanupOldFiles(currentRequest).catch(() => {});
  } catch (err) {
    console.error(`❌ Audio generation error:`, err.message);
    res.status(500).json({ error: err.message || "Failed to generate audio" });
  }
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    port,
    ragUrl: RAG_URL,
    ragTimeoutMs: RAG_TIMEOUT_MS,
    ttsVoice: TTS_VOICE,
    pythonCmd: PYTHON_CMD,
    timestamp: new Date().toISOString(),
  });
});

app.listen(port, () => {
  console.log(`\n✅ Server running on http://localhost:${port}`);
  console.log(`🔗 Health check: http://localhost:${port}/health\n`);
});
