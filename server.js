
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

function buildCropExpression(points) {
  if (!points.length) {
    return "max(0,min(iw-ow,(iw-ow)/2))";
  }

  let expression = String(points[points.length - 1].x);

  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i];
    const b = points[i + 1];
    const difference = b.time - a.time;

    if (difference <= 0) continue;

    const linear =
      "(" + a.x + "+(" + b.x + "-" + a.x +
      ")*(t-" + a.time + ")/" + difference + ")";

    expression =
      "if(lt(t," + b.time + ")," +
      linear + "," + expression + ")";
  }

  expression =
    "if(lt(t," + points[0].time + ")," +
    points[0].x + "," + expression + ")";

  return "max(0,min(iw-ow,(" +
    expression + ")*iw-ow/2))";
}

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

  let tracking = [];

  try {
    const received = JSON.parse(req.body.tracking || "[]");

    if (Array.isArray(received)) {
      tracking = received
        .filter(point =>
          Number.isFinite(Number(point.time)) &&
          Number.isFinite(Number(point.x)) &&
          Number(point.time) >= 0 &&
          Number(point.time) <= duration &&
          Number(point.x) >= 0 &&
          Number(point.x) <= 1
        )
        .map(point => ({
          time: Number(point.time),
          x: Number(point.x)
        }))
        .sort((a, b) => a.time - b.time)
        .slice(0, 250);
    }
  } catch (error) {
    tracking = [];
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
    const cropX = buildCropExpression(tracking);

    args.push(
      "-vf",
      "scale=720:1280:force_original_aspect_ratio=increase," +
      "crop=720:1280:x='" + cropX + "':y=0"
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

  if (!ffmpegPath) {
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({
      error: "No se encontró el motor FFmpeg."
    });
  }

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
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("CLIPIA AI PRO funcionando en puerto " + PORT);
});
