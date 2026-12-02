import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildZipBuffer } from "./zip-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function escapeXml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildContentTypesXml() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="json" ContentType="application/json" />',
    '  <Default Extension="vsixmanifest" ContentType="text/xml" />',
    '  <Default Extension="md" ContentType="text/markdown" />',
    '  <Default Extension="png" ContentType="image/png" />',
    '  <Default Extension="js" ContentType="application/javascript" />',
    '  <Default Extension="txt" ContentType="text/plain" />',
    '  <Override PartName="/extension/LICENSE" ContentType="text/plain" />',
    "</Types>",
    "",
  ].join("\n");
}

function buildVsixManifestXml(pkg) {
  const tags = Array.isArray(pkg.keywords) ? pkg.keywords.join(",") : "";
  const categories = Array.isArray(pkg.categories) ? pkg.categories.join(",") : "Linters,Testing,Other";
  const vscodeEngine = pkg.engines?.vscode ?? "^1.85.0";
  const repoUrl = pkg.repository?.url ?? "https://github.com/dark-vector-cognition/mergelock-vscode.git";
  const homepage = pkg.homepage ?? "https://darkvectorcognition.ai/mergelock/";
  const bugsUrl = pkg.bugs?.url ?? "https://mergelock.darkvectorcognition.ai/feedback";

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">',
    "  <Metadata>",
    `    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}" />`,
    `    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>`,
    `    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>`,
    `    <Tags>${escapeXml(tags)}</Tags>`,
    `    <Categories>${escapeXml(categories)}</Categories>`,
    "    <GalleryFlags>Public</GalleryFlags>",
    "    <Properties>",
    `      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(vscodeEngine)}" />`,
    '      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />',
    '      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />',
    '      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />',
    `      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escapeXml(repoUrl)}" />`,
    `      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="${escapeXml(homepage)}" />`,
    `      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${escapeXml(bugsUrl)}" />`,
    '      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="#07080a" />',
    '      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="dark" />',
    "    </Properties>",
    "    <License>extension/LICENSE</License>",
    "    <Icon>extension/images/icon.png</Icon>",
    "  </Metadata>",
    "  <Installation>",
    '    <InstallationTarget Id="Microsoft.VisualStudio.Code" />',
    "  </Installation>",
    "  <Dependencies />",
    "  <Assets>",
    '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />',
    '    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />',
    '    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />',
    '    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/images/icon.png" Addressable="true" />',
    "  </Assets>",
    "</PackageManifest>",
    "",
  ].join("\n");
}

function main() {
  const pkgPath = path.join(rootDir, "package.json");
  const readmePath = path.join(rootDir, "README.md");
  const licensePath = path.join(rootDir, "LICENSE");
  const iconPath = path.join(rootDir, "images", "icon.png");
  const distEntryPath = path.join(rootDir, "dist", "extension.js");

  for (const requiredFile of [pkgPath, readmePath, licensePath, iconPath, distEntryPath]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(`Missing required VSIX asset: ${requiredFile}`);
    }
  }

  const pkgRaw = fs.readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(pkgRaw);

  const entries = [
    { name: "[Content_Types].xml", data: Buffer.from(buildContentTypesXml(), "utf8") },
    { name: "extension.vsixmanifest", data: Buffer.from(buildVsixManifestXml(pkg), "utf8") },
    { name: "extension/package.json", data: Buffer.from(pkgRaw, "utf8") },
    { name: "extension/README.md", data: fs.readFileSync(readmePath) },
    { name: "extension/LICENSE", data: fs.readFileSync(licensePath) },
    { name: "extension/images/icon.png", data: fs.readFileSync(iconPath) },
    { name: "extension/dist/extension.js", data: fs.readFileSync(distEntryPath) },
  ];

  const vsixBuffer = buildZipBuffer(entries);
  const outName = `mergelock-vscode-${pkg.version}.vsix`;
  const outPath = path.join(rootDir, outName);
  fs.writeFileSync(outPath, vsixBuffer);
  console.log(`Packaged ${outPath} (${vsixBuffer.length} bytes, ${entries.length} entries)`);
}

main();
