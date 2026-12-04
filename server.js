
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
  limits: { fileSize: 500 * 1024 * 1024 }
});

app.get("/", (req, res) => {
  res.json({
    app: "CLIPIA AI PRO",
    status: "Servidor funcionando"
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
      if (code !== 0) {
        return resolve(null);
      }

      const matches = [
        ...logs.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)
      ];

      if (!matches.length) {
        return resolve(null);
      }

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

app.post("/api/clip", upload.single("video"), async (req, res) => {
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

  if (!ffmpegPath) {
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({
      error: "No se encontró el motor FFmpeg."
    });
  }

  const id = crypto.randomUUID();
  const output = path.join(os.tmpdir(), id + ".mp4");

  try {
    let videoFilter = null;

    if (format === "vertical") {
      const crop = await detectBlackBorders(
        req.file.path,
        start,
        duration
      );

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
      "-i", req.file.path,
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

    const ffmpeg = spawn(ffmpegPath, args);
    let errorOutput = "";

    ffmpeg.stderr.on("data", data => {
      errorOutput += data.toString();
      if (errorOutput.length > 5000) {
        errorOutput = errorOutput.slice(-5000);
      }
    });

    ffmpeg.on("error", () => {
      fs.unlink(req.file.path, () => {});
      fs.unlink(output, () => {});

      if (!res.headersSent) {
        res.status(500).json({
          error: "No se pudo iniciar el motor de video."
        });
      }
    });

    ffmpeg.on("close", code => {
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

      if (res.headersSent) {
        fs.unlink(output, () => {});
        return;
      }

      res.download(output, "CLIPIA_AI_PRO.mp4", err => {
        fs.unlink(output, () => {});

        if (err) {
          console.error("Error al enviar el clip:", err);
        }
      });
    });

  } catch (error) {
    fs.unlink(req.file.path, () => {});
    fs.unlink(output, () => {});

    if (!res.headersSent) {
      res.status(500).json({
        error: "No se pudo analizar el video."
      });
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("CLIPIA AI PRO funcionando en puerto " + PORT);
});
