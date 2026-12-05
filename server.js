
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

// Configuración pública necesaria para Google Picker.
app.get("/api/config", (req, res) => {
  res.json({
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    apiKey: process.env.GOOGLE_API_KEY || "",
    appId: PROJECT_NUMBER
  });
});

// Detecta los bordes negros del video.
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

function removeFile(file) {
  if (file) fs.unlink(file, () => {});
}

// Procesa el video y entrega el clip terminado.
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
        error: "No se encontró el motor FFmpeg."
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
      if (err) console.error("Error al enviar el clip:", err);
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

// Procesar videos cargados desde el dispositivo.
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

// Procesar videos seleccionados desde Google Drive.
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
    auth.setCredentials({ access_token: accessToken });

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
        error: "El archivo seleccionado no parece ser un video."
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
