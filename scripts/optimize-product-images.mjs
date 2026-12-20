import nextEnv from "@next/env";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const bucket = process.env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET;
const applyChanges = process.argv.includes("--apply");
const pageSize = 100;
const maxDimension = 1600;
const imageExtensions = new Set(["jpg", "jpeg", "png", "webp"]);

if (!supabaseUrl || !serviceRoleKey || !bucket) {
  throw new Error(
    "Set NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET in .env.local.",
  );
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function listImages(prefix = "") {
  const images = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: pageSize,
      offset,
      sortBy: { column: "name", order: "asc" },
    });

    if (error) {
      throw new Error(`Unable to list storage objects in "${prefix}": ${error.message}`);
    }

    for (const item of data ?? []) {
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (!item.id) {
        for (const nestedPath of await listImages(path)) images.push(nestedPath);
        continue;
      }

      const extension = item.name.split(".").pop()?.toLowerCase();
      if (extension && imageExtensions.has(extension)) images.push(path);
    }

    if (!data || data.length < pageSize) break;
    offset += data.length;
  }

  return images;
}

async function optimizeImage(path) {
  const { data: image, error: downloadError } = await supabase.storage.from(bucket).download(path);
  if (downloadError || !image) {
    throw new Error(`Unable to download "${path}": ${downloadError?.message ?? "No image data returned."}`);
  }

  const original = Buffer.from(await image.arrayBuffer());
  const optimized = await sharp(original)
    .rotate()
    .resize({
      width: maxDimension,
      height: maxDimension,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 78, effort: 5 })
    .toBuffer();

  if (optimized.length >= original.length) {
    return { path, originalBytes: original.length, optimizedBytes: original.length, changed: false };
  }

  if (applyChanges) {
    const { error: uploadError } = await supabase.storage.from(bucket).upload(path, optimized, {
      contentType: "image/webp",
      cacheControl: "3600",
      upsert: true,
    });
    if (uploadError) {
      throw new Error(`Unable to replace "${path}": ${uploadError.message}`);
    }
  }

  return { path, originalBytes: original.length, optimizedBytes: optimized.length, changed: true };
}

const imagePaths = await listImages();
let originalTotal = 0;
let optimizedTotal = 0;
let changedCount = 0;

console.log(
  `${applyChanges ? "Applying" : "Dry run:"} optimizing ${imagePaths.length} images in bucket "${bucket}".`,
);

for (const path of imagePaths) {
  const result = await optimizeImage(path);
  originalTotal += result.originalBytes;
  optimizedTotal += result.optimizedBytes;
  if (result.changed) changedCount += 1;
  console.log(
    `${result.changed ? (applyChanges ? "Updated" : "Would update") : "Already size-efficient"}: ${path} (${result.originalBytes} -> ${result.optimizedBytes} bytes)`,
  );
}

const savedBytes = originalTotal - optimizedTotal;
const reduction = originalTotal ? ((savedBytes / originalTotal) * 100).toFixed(1) : "0.0";
console.log(
  `${applyChanges ? "Updated" : "Would update"} ${changedCount}/${imagePaths.length} images; estimated saving ${savedBytes} bytes (${reduction}%).`,
);
if (!applyChanges) console.log("Review the estimate, then rerun with -- --apply to overwrite optimized objects.");
