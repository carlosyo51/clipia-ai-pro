
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const ffmpegPath = require("ffmpeg-static");
const { spawn } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const app = express();

app.use(cors());

const PORT = process.env.PORT || 3000;

const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: 500 * 1024 * 1024
  }
});

app.get("/", (req, res) => {
  res.json({
    app: "CLIPIA AI PRO",
    status: "Servidor funcionando"
  });
});

app.post("/api/clip", upload.single("video"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: "No se recibió ningún video."
    });
  }

  const start = Number(req.body.start);
  const duration = Number(req.body.duration);
  const format = req.body.format;

  if (
    !Number.isFinite(start) ||
    start < 0 ||
    ![30, 60, 120, 180].includes(duration) ||
    !["vertical", "original"].includes(format)
  ) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({
      error: "Los datos del clip no son válidos."
    });
  }

  const id = crypto.randomUUID();
  const output = path.join(os.tmpdir(), id + ".mp4");

  const args = [
    "-y",
    "-ss", String(start),
    "-i", req.file.path,
    "-t", String(duration),
    "-map", "0:v:0",
    "-map", "0:a?"
  ];

  if (format === "vertical") {
    args.push(
      "-vf",
      "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280"
    );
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

  const process = spawn(ffmpegPath, args);

  let errorOutput = "";

  process.stderr.on("data", data => {
    errorOutput += data.toString();
  });

  process.on("error", () => {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({
      error: "No se pudo iniciar el motor de video."
    });
  });

  process.on("close", code => {
    fs.unlink(req.file.path, () => {});

    if (code !== 0) {
      fs.unlink(output, () => {});
      if (!res.headersSent) {
        res.status(500).json({
          error: "No se pudo procesar el video.",
          details: errorOutput.slice(-1500)
        });
      }
      return;
    }

    res.download(output, "CLIPIA_AI_PRO.mp4", err => {
      fs.unlink(output, () => {});

      if (err) {
        console.error("Error al enviar el clip:", err);
      }
    });
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("CLIPIA AI PRO funcionando en puerto " + PORT);
});
