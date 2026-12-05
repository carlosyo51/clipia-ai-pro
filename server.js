
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const ffmpegPath = require("ffmpeg-static");
const { spawn } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { google } = require("googleapis");
const { pipeline } = require("stream/promises");

const app = express();
app.use(cors());

const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 500 * 1024 * 1024;
const PROJECT_NUMBER = "156784019894";

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_FILE_SIZE }
});

app.get("/", (req, res) => {
  res.json({
    app: "CLIPIA AI PRO",
    status: "Servidor funcionando"
  });
});

app.get("/api/config", (req, res) => {
  res.json({
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    apiKey: process.env.GOOGLE_API_KEY || "",
    appId: PROJECT_NUMBER
  });
});

function removeFile(file) {
  if (file) fs.unlink(file, () => {});
}

// Detectar bordes negros.
function detectBlackBorders(input, start, duration) {
  return new Promise((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-ss", String(start),
      "-i", input,
      "-t", String(duration),
      "-vf", "cropdetect=limit=0.08:round=2:reset=0",
      "-an",
      "-f", "null",
      "-"
    ];

    const detector = spawn(ffmpegPath, args);
    let logs = "";

    detector.stderr.on("data", data => {
      logs += data.toString();
    });

    detector.on("error", reject);

    detector.on("close", code => {
      if (code !== 0) return resolve(null);

      const matches = [
        ...logs.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)
      ];

      if (!matches.length) return resolve(null);

      const last = matches[matches.length - 1];

      resolve({
        width: Number(last[1]),
        height: Number(last[2]),
        x: Number(last[3]),
        y: Number(last[4])
      });
    });
  });
}

// Procesar y cortar video.
async function processVideo(input, start, duration, format, res) {
  let output = null;

  try {
    if (
      !Number.isFinite(start) ||
      start < 0 ||
      ![30, 60, 120, 180].includes(duration) ||
      !["vertical", "original"].includes(format)
    ) {
      return res.status(400).json({
        error: "Los datos del clip no son válidos."
      });
    }

    if (!ffmpegPath) {
      return res.status(500).json({
        error: "No se encontró FFmpeg."
      });
    }

    output = path.join(os.tmpdir(), crypto.randomUUID() + ".mp4");

    let videoFilter = null;

    if (format === "vertical") {
      const crop = await detectBlackBorders(input, start, duration);

      if (crop) {
        videoFilter =
          "crop=" + crop.width + ":" + crop.height +
          ":" + crop.x + ":" + crop.y +
          ",scale=720:1280:force_original_aspect_ratio=increase," +
          "crop=720:1280";
      } else {
        videoFilter =
          "scale=720:1280:force_original_aspect_ratio=increase," +
          "crop=720:1280";
      }
    }

    const args = [
      "-y",
      "-ss", String(start),
      "-i", input,
      "-t", String(duration),
      "-map", "0:v:0",
      "-map", "0:a?"
    ];

    if (videoFilter) {
      args.push("-vf", videoFilter);
    }

    args.push(
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "28",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
      output
    );

    await new Promise((resolve, reject) => {
      const ffmpeg = spawn(ffmpegPath, args);
      let errorOutput = "";

      ffmpeg.stderr.on("data", data => {
        errorOutput += data.toString();
        if (errorOutput.length > 5000) {
          errorOutput = errorOutput.slice(-5000);
        }
      });

      ffmpeg.on("error", reject);

      ffmpeg.on("close", code => {
        if (code === 0) return resolve();
        reject(new Error(errorOutput.slice(-1500) || "Error de FFmpeg."));
      });
    });

    res.download(output, "CLIPIA_AI_PRO.mp4", err => {
      removeFile(output);
      if (err) console.error("Error enviando clip:", err);
    });

  } catch (error) {
    console.error("Error procesando video:", error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "No se pudo procesar el video.",
        details: error.message
      });
    }

    removeFile(output);
  } finally {
    removeFile(input);
  }
}

// Analizar video con Gemini.
async function analyzeWithGemini(input, mimeType, desiredDuration) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Falta configurar GEMINI_API_KEY en Render.");
  }

  const { GoogleGenAI } = await import("@google/genai");

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
  });

  const video = await ai.files.upload({
    file: input,
    config: {
      mimeType: mimeType || "video/mp4"
    }
  });

  let readyFile = video;
  let attempts = 0;

  while (
    !readyFile.state ||
    readyFile.state.toString() !== "ACTIVE"
  ) {
    if (readyFile.state &&
        readyFile.state.toString() === "FAILED") {
      throw new Error("Gemini no pudo procesar el video.");
    }

    if (attempts >= 60) {
      throw new Error("El análisis está tardando demasiado. Inténtalo otra vez.");
    }

    await new Promise(resolve => setTimeout(resolve, 5000));

    readyFile = await ai.files.get({
      name: video.name
    });

    attempts++;
  }

  const prompt = `
Analiza este video completo, incluyendo sus conversaciones,
audio, reacciones y situaciones.

Tu trabajo es encontrar los mejores momentos para crear clips
atractivos para Facebook, Instagram y TikTok.

Busca especialmente:
- Preguntas sorprendentes.
- Respuestas inesperadas.
- Discusiones y confrontaciones.
- Reacciones espontáneas.
- Momentos graciosos.
- Frases impactantes.
- Situaciones que despierten curiosidad.
- Conversaciones con potencial viral.

Duración deseada de cada clip: ${desiredDuration} segundos.

Selecciona hasta 8 momentos realmente interesantes.
Evita repetir momentos y evita inventar situaciones.

Devuelve exclusivamente JSON válido, sin Markdown ni explicaciones,
con esta estructura:

{
  "clips": [
    {
      "startSeconds": 30,
      "endSeconds": 90,
      "title": "Título atractivo",
      "reason": "Por qué este momento puede interesar",
      "score": 95
    }
  ]
}

Las marcas de tiempo deben corresponder al video original.
El inicio debe ser menor que el final.
Ordena los momentos por puntuación, del más interesante
al menos interesante.
`;

  const response = await ai.models.generateContent({
    model: "gemini-3.8-flash",
    contents: [{
      role: "user",
      parts: [
        {
          fileData: {
            fileUri: readyFile.uri,
            mimeType: readyFile.mimeType
          }
        },
        {
          text: prompt
        }
      ]
    }]
  });

  const answer = response.text || "";
  const clean = answer
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const first = clean.indexOf("{");
  const last = clean.lastIndexOf("}");

  if (first === -1 || last === -1) {
    throw new Error("Gemini no devolvió resultados válidos.");
  }

  const result = JSON.parse(clean.slice(first, last + 1));

  const clips = (result.clips || [])
    .filter(clip =>
      Number.isFinite(Number(clip.startSeconds)) &&
      Number.isFinite(Number(clip.endSeconds)) &&
      Number(clip.startSeconds) >= 0 &&
      Number(clip.endSeconds) > Number(clip.startSeconds)
    )
    .slice(0, 8)
    .map(clip => ({
      startSeconds: Number(clip.startSeconds),
      endSeconds: Number(clip.endSeconds),
      title: String(clip.title || "Momento interesante"),
      reason: String(clip.reason || ""),
      score: Math.max(0, Math.min(100, Number(clip.score) || 0))
    }));

  return { clips };
}

// Analizar video cargado desde el dispositivo.
app.post("/api/analyze", upload.single("video"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: "No se recibió ningún video."
    });
  }

  try {
    const duration = Number(req.body.duration) || 60;

    const result = await analyzeWithGemini(
      req.file.path,
      req.file.mimetype,
      duration
    );

    res.json(result);

  } catch (error) {
    console.error("Error Gemini:", error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "No se pudo analizar el video.",
        details: error.message
      });
    }
  } finally {
    removeFile(req.file.path);
  }
});

// Analizar video seleccionado en Google Drive.
app.post("/api/analyze-drive", express.json(), async (req, res) => {
  const { fileId, accessToken, duration } = req.body || {};

  if (!fileId || !accessToken) {
    return res.status(400).json({
      error: "Selecciona un video y conecta Google Drive."
    });
  }

  const input = path.join(os.tmpdir(), crypto.randomUUID() + ".video");

  try {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({
      access_token: accessToken
    });

    const drive = google.drive({
      version: "v3",
      auth
    });

    const metadata = await drive.files.get({
      fileId,
      fields: "id,name,mimeType,size"
    });

    const file = metadata.data;

    if (!file.mimeType || !file.mimeType.startsWith("video/")) {
      return res.status(400).json({
        error: "El archivo seleccionado no es un video."
      });
    }

    if (file.size && Number(file.size) > MAX_FILE_SIZE) {
      return res.status(413).json({
        error: "El video supera el límite de 500 MB."
      });
    }

    const download = await drive.files.get(
      {
        fileId,
        alt: "media"
      },
      {
        responseType: "stream"
      }
    );

    await pipeline(
      download.data,
      fs.createWriteStream(input)
    );

    const result = await analyzeWithGemini(
      input,
      file.mimeType,
      Number(duration) || 60
    );

    res.json(result);

  } catch (error) {
    console.error("Error analizando video de Drive:", error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "No se pudo analizar el video de Drive.",
        details: error.message
      });
    }
  } finally {
    removeFile(input);
  }
});

// Cortar video del dispositivo.
app.post("/api/clip", upload.single("video"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: "No se recibió ningún video."
    });
  }

  await processVideo(
    req.file.path,
    Number(req.body.start),
    Number(req.body.duration),
    req.body.format,
    res
  );
});

// Cortar video de Google Drive.
app.post("/api/clip-drive", express.json(), async (req, res) => {
  const { fileId, accessToken, start, duration, format } = req.body || {};

  if (!fileId || !accessToken) {
    return res.status(400).json({
      error: "Falta seleccionar un video o conectar Google Drive."
    });
  }

  const startValue = Number(start);
  const durationValue = Number(duration);

  if (
    !Number.isFinite(startValue) ||
    startValue < 0 ||
    ![30, 60, 120, 180].includes(durationValue) ||
    !["vertical", "original"].includes(format)
  ) {
    return res.status(400).json({
      error: "Los datos del clip no son válidos."
    });
  }

  const input = path.join(os.tmpdir(), crypto.randomUUID() + ".video");

  try {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({
      access_token: accessToken
    });

    const drive = google.drive({
      version: "v3",
      auth
    });

    const metadata = await drive.files.get({
      fileId,
      fields: "id,name,mimeType,size"
    });

    const file = metadata.data;

    if (!file.mimeType || !file.mimeType.startsWith("video/")) {
      return res.status(400).json({
        error: "El archivo seleccionado no es un video."
      });
    }

    if (file.size && Number(file.size) > MAX_FILE_SIZE) {
      return res.status(413).json({
        error: "El video supera el límite de 500 MB."
      });
    }

    const download = await drive.files.get(
      {
        fileId,
        alt: "media"
      },
      {
        responseType: "stream"
      }
    );

    await pipeline(
      download.data,
      fs.createWriteStream(input)
    );

    await processVideo(
      input,
      startValue,
      durationValue,
      format,
      res
    );

  } catch (error) {
    console.error("Error con Google Drive:", error);
    removeFile(input);

    if (!res.headersSent) {
      res.status(500).json({
        error: "No se pudo obtener el video de Google Drive.",
        details: error.message
      });
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("CLIPIA AI PRO funcionando en puerto " + PORT);
});
