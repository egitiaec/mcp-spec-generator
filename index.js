#!/usr/bin/env node
/**
 * MCP Server: Spec Generator for alfred-egit workspace
 * Converts User Story documents into SPEC_KIT_TEMPLATE format (.md files)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import Anthropic from "@anthropic-ai/sdk";
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import mammoth from "mammoth";

const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

// ── Config ────────────────────────────────────────────────────────────────────
const WORKSPACE_SPECS_DIR = process.env.SPECS_DIR ||
  path.join(process.env.HOME, "alfred-egit", "workspace", "specs");

const SPEC_TEMPLATE = `# SPEC KIT TEMPLATE (EGIT)

---

## 1. Contexto de Negocio
Breve descripción del problema, oportunidad o necesidad de negocio que motiva este requerimiento.

---

## 2. Actores del Sistema
- Listar todos los actores internos y externos que interactúan con el sistema (usuarios, sistemas, servicios, etc.)

---

## 3. Flujos Principales
- Describir los pasos principales que componen el flujo del proceso/requerimiento.
- Usar listas numeradas o diagramas simples cuando sea posible.

---

## 4. Integraciones
- Enumerar y describir integraciones con sistemas externos, APIs, proveedores, etc. (si aplica)

---

## 5. Criterios de Aceptación
- Lista de condiciones que deben cumplirse para que el requerimiento se considere completo y aceptado por el cliente/usuario.

---

## 6. Estimación de Complejidad
- Clasificación tentativa: Baja / Media / Alta
- Factores de complejidad principales (tecnología, dependencias externas, reglas de negocio sofisticadas, etc.)

---

## 7. Observaciones Adicionales
- Espacio libre para notas, aclaraciones, restricciones, etc.`;

// ── Anthropic client (lazy init) ──────────────────────────────────────────────
let anthropic = null;
function getAnthropic() {
  if (!anthropic) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY env var not set");
    anthropic = new Anthropic({ apiKey });
  }
  return anthropic;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function getNextSpecNumber() {
  if (!fs.existsSync(WORKSPACE_SPECS_DIR)) return "001";
  const dirs = fs.readdirSync(WORKSPACE_SPECS_DIR)
    .filter(d => /^\d{3}-/.test(d))
    .map(d => parseInt(d.slice(0, 3), 10))
    .filter(n => !isNaN(n));
  const max = dirs.length ? Math.max(...dirs) : 0;
  return String(max + 1).padStart(3, "0");
}

function slugify(text) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 40);
}

function listExistingSpecs() {
  if (!fs.existsSync(WORKSPACE_SPECS_DIR)) return [];
  return fs.readdirSync(WORKSPACE_SPECS_DIR)
    .filter(d => /^\d{3}-/.test(d))
    .map(d => {
      const folderPath = path.join(WORKSPACE_SPECS_DIR, d);
      const specFile = findSpecFile(folderPath);
      return { folder: d, specFile: specFile ? path.basename(specFile) : null };
    });
}

function findSpecFile(folderPath) {
  if (!fs.existsSync(folderPath)) return null;
  const files = fs.readdirSync(folderPath);
  // Prefer *-SPEC.md, fall back to spec.md for backwards compatibility
  const specFile = files.find(f => f.endsWith("-SPEC.md")) || files.find(f => f === "spec.md");
  return specFile ? path.join(folderPath, specFile) : null;
}

function extractHUName(text) {
  // Try to find HU identifier patterns: "HU-016", "HU016", "Historia de Usuario 16", etc.
  const patterns = [
    /\b(HU[-\s]?\d{3,}[\w-]*)/i,
    /\b(US[-\s]?\d{3,}[\w-]*)/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return slugify(match[1]);
  }
  return null;
}

async function extractTextFromFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  }
  if (ext === ".pdf") {
    const buffer = fs.readFileSync(filePath);
    const result = await pdfParse(buffer);
    return result.text;
  }
  if (ext === ".md" || ext === ".txt") {
    return fs.readFileSync(filePath, "utf-8");
  }
  throw new Error(`Formato no soportado: ${ext}. Usa .docx, .pdf, .md o .txt`);
}

async function callClaude(userStoryText) {
  const client = getAnthropic();
  const message = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    messages: [
      {
        role: "user",
        content: `Eres un analista de software experto. Tu tarea es convertir el siguiente documento de Historia de Usuario al formato SPEC KIT (EGIT).

TEMPLATE A USAR:
${SPEC_TEMPLATE}

REGLAS:
- Mantén el formato exacto del template (mismos encabezados, misma numeración)
- Extrae y organiza la información del documento fuente en las secciones correspondientes
- Si el documento no tiene información para una sección, escribe "N/A" o una deducción razonable
- En la sección de Criterios de Aceptación, usa checkboxes markdown: \`- [ ] criterio\`
- En la sección de Estimación de Complejidad, elige entre Baja / Media / Alta y justifica brevemente
- Agrega un encabezado con el título de la feature, módulo, HUs cubiertas y estado (🟡 Draft)
- El output debe ser SOLO el documento .md resultante, sin explicaciones adicionales

DOCUMENTO DE HISTORIA DE USUARIO:
${userStoryText}`,
      },
    ],
  });

  return message.content[0].text;
}

// ── MCP Server ────────────────────────────────────────────────────────────────
const server = new Server(
  { name: "mcp-spec-generator", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "get_spec_template",
      description: "Returns the SPEC_KIT_TEMPLATE used in the alfred-egit workspace",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "list_specs",
      description: "Lists existing spec folders in the alfred-egit workspace/specs directory",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "read_spec",
      description: "Reads the content of an existing spec file (*-SPEC.md) inside a spec folder",
      inputSchema: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            description: "Spec folder name (e.g. '004-whatsapp')",
          },
        },
        required: ["folder"],
      },
    },
    {
      name: "generate_spec",
      description:
        "Converts a User Story document into a SPEC_KIT formatted .md file named {hu-name}-SPEC.md and saves it to workspace/specs/. Returns the file path.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description:
              "Absolute path to a .docx, .pdf, .md or .txt file containing the User Story. Use this OR user_story_text, not both.",
          },
          user_story_text: {
            type: "string",
            description: "Plain text content of the User Story document. Use this OR file_path.",
          },
          hu_name: {
            type: "string",
            description:
              "Name of the HU/US used for the file name (e.g. 'HU-016-whatsapp'). If omitted, it is extracted from the document content.",
          },
          feature_slug: {
            type: "string",
            description:
              "Short slug for the feature folder name (e.g. 'pagos-online'). If omitted, it is inferred from the content.",
          },
          spec_number: {
            type: "string",
            description:
              "3-digit spec number (e.g. '007'). If omitted, the next available number is used.",
          },
        },
        required: ["user_story_text"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    // ── get_spec_template ─────────────────────────────────────────────────────
    if (name === "get_spec_template") {
      return {
        content: [{ type: "text", text: SPEC_TEMPLATE }],
      };
    }

    // ── list_specs ────────────────────────────────────────────────────────────
    if (name === "list_specs") {
      const specs = listExistingSpecs();
      if (specs.length === 0) {
        return { content: [{ type: "text", text: "No specs found in workspace/specs/" }] };
      }
      const lines = specs.map(s =>
        `- ${s.folder} (${s.specFile ? `📄 ${s.specFile}` : "❌ sin spec"})`
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    // ── read_spec ─────────────────────────────────────────────────────────────
    if (name === "read_spec") {
      const folder = args.folder;
      const folderPath = path.join(WORKSPACE_SPECS_DIR, folder);
      const specFile = findSpecFile(folderPath);
      if (!specFile) {
        return {
          content: [{ type: "text", text: `Spec not found in folder: ${folder}` }],
          isError: true,
        };
      }
      const content = fs.readFileSync(specFile, "utf-8");
      return { content: [{ type: "text", text: content }] };
    }

    // ── generate_spec ─────────────────────────────────────────────────────────
    if (name === "generate_spec") {
      const { file_path, user_story_text, hu_name, feature_slug, spec_number } = args;

      if (!file_path && !user_story_text) {
        return {
          content: [{ type: "text", text: "Error: debes proporcionar file_path o user_story_text" }],
          isError: true,
        };
      }

      // Extract text from file or use provided text
      let sourceText;
      if (file_path) {
        if (!fs.existsSync(file_path)) {
          return {
            content: [{ type: "text", text: `Archivo no encontrado: ${file_path}` }],
            isError: true,
          };
        }
        sourceText = await extractTextFromFile(file_path);
      } else {
        sourceText = user_story_text;
      }

      // Determine spec number
      const number = spec_number || getNextSpecNumber();

      // Generate spec content via Claude
      const specContent = await callClaude(sourceText);

      // Determine HU name for the file: explicit > extracted from text > extracted from generated content
      let huSlug = hu_name ? slugify(hu_name) : extractHUName(sourceText);
      if (!huSlug) {
        const titleMatch = specContent.match(/^#\s+(.+)/m);
        huSlug = titleMatch
          ? slugify(titleMatch[1].replace(/feature:/i, "").trim())
          : slugify(user_story_text.slice(0, 60));
      }

      // Determine folder slug: explicit > same as huSlug
      const folderSlug = feature_slug ? slugify(feature_slug) : huSlug;

      const folderName = `${number}-${folderSlug}`;
      const specFileName = `${huSlug}-SPEC.md`;
      const specDir = path.join(WORKSPACE_SPECS_DIR, folderName);
      const tasksDir = path.join(specDir, "tasks");

      fs.mkdirSync(specDir, { recursive: true });
      fs.mkdirSync(tasksDir, { recursive: true });

      const specFilePath = path.join(specDir, specFileName);
      fs.writeFileSync(specFilePath, specContent, "utf-8");

      // Create empty tasks.md placeholder
      const tasksFilePath = path.join(tasksDir, "tasks.md");
      if (!fs.existsSync(tasksFilePath)) {
        fs.writeFileSync(
          tasksFilePath,
          `# Tasks — ${folderName}\n\n> Generado automáticamente. Completar con tareas de implementación.\n\n- [ ] Revisar y aprobar spec\n`,
          "utf-8"
        );
      }

      return {
        content: [
          {
            type: "text",
            text: [
              `✅ Spec generada exitosamente`,
              `📁 Carpeta: workspace/specs/${folderName}/`,
              `📄 Archivo: workspace/specs/${folderName}/${specFileName}`,
              ``,
              `--- CONTENIDO GENERADO ---`,
              specContent,
            ].join("\n"),
          },
        ],
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
