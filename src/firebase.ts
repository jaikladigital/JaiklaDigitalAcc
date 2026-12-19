import { initializeApp, FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, Auth, signInWithPopup, User } from 'firebase/auth';
import {
  getFirestore,
  Firestore,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import {
  getStorage,
  FirebaseStorage,
  ref,
  uploadBytesResumable,
  getDownloadURL,
  listAll,
  getMetadata,
  deleteObject,
} from 'firebase/storage';
import appletConfig from '../firebase-applet-config.json';

/**
 * Firebase configuration supports both:
 * 1) Vercel / Vite environment variables (VITE_FIREBASE_*)
 * 2) AI Studio auto-provisioned firebase-applet-config.json
 */
const DEFAULT_APP_PROJECT_ID = 'gen-lang-client-0436034249';
const DEFAULT_APP_FIRESTORE_DATABASE_ID = 'ai-studio-eb0394cd-ec3a-462a-8383-7cfe2f43eca9';

const envApiKey = (import.meta.env.VITE_FIREBASE_API_KEY || '').trim();
const envProjectId = (import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim();
const envDatabaseId = (import.meta.env.VITE_FIREBASE_DATABASE_ID || '').trim();
const configDatabaseId = (
  (appletConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId || ''
).trim();

const resolvedProjectId = envProjectId || appletConfig.projectId;
const candidateDatabaseId =
  envDatabaseId && envDatabaseId !== '(default)'
    ? envDatabaseId
    : configDatabaseId && configDatabaseId !== '(default)'
      ? configDatabaseId
      : resolvedProjectId === DEFAULT_APP_PROJECT_ID
        ? DEFAULT_APP_FIRESTORE_DATABASE_ID
        : envDatabaseId || configDatabaseId || '(default)';

const firebaseConfig = {
  apiKey: envApiKey || appletConfig.apiKey,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || appletConfig.authDomain,
  projectId: resolvedProjectId,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || appletConfig.storageBucket,
  messagingSenderId:
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || appletConfig.messagingSenderId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || appletConfig.appId,
  firestoreDatabaseId: candidateDatabaseId,
};

export const app: FirebaseApp = initializeApp(firebaseConfig);

const databaseId = candidateDatabaseId || '(default)';

export const db: Firestore =
  databaseId && databaseId !== '(default)'
    ? getFirestore(app, databaseId)
    : getFirestore(app);

export const auth: Auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('https://www.googleapis.com/auth/drive.readonly');
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Strict in-memory cache for Google Drive OAuth access token (never stored in localStorage/sessionStorage)
let cachedDriveAccessToken: string | null = null;
let driveTokenExpiresAt = 0;

export function setDriveAccessToken(token: string | null, expiresInSeconds = 3300): void {
  if (!token) {
    cachedDriveAccessToken = null;
    driveTokenExpiresAt = 0;
    return;
  }
  cachedDriveAccessToken = token;
  driveTokenExpiresAt = Date.now() + expiresInSeconds * 1000;
}

export function getDriveAccessToken(): string | null {
  if (!cachedDriveAccessToken) return null;
  if (driveTokenExpiresAt > 0 && Date.now() >= driveTokenExpiresAt) {
    cachedDriveAccessToken = null;
    driveTokenExpiresAt = 0;
    return null;
  }
  return cachedDriveAccessToken;
}

export function clearDriveAccessToken(): void {
  cachedDriveAccessToken = null;
  driveTokenExpiresAt = 0;
}

export async function requestDriveAccessToken(): Promise<{ user: User; accessToken: string }> {
  const driveProvider = new GoogleAuthProvider();
  driveProvider.addScope('https://www.googleapis.com/auth/drive.readonly');
  if (auth.currentUser?.email) {
    driveProvider.setCustomParameters({
      login_hint: auth.currentUser.email,
      prompt: 'consent',
    });
  } else {
    driveProvider.setCustomParameters({ prompt: 'select_account' });
  }
  const result = await signInWithPopup(auth, driveProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error('ไม่ได้รับสิทธิ์เข้าถึง Google Drive จากหน้าต่างยืนยันตัวตน กรุณาลองใหม่อีกครั้ง');
  }
  setDriveAccessToken(credential.accessToken);
  return { user: result.user, accessToken: credential.accessToken };
}

export const storage: FirebaseStorage = getStorage(app);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function getFirebaseTargetInfo(): { projectId: string; databaseId: string } {
  return {
    projectId: firebaseConfig.projectId || '',
    databaseId: databaseId || '(default)',
  };
}

function buildFirestoreErrorInfo(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  return {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
}

export function logFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.error(
    'Firestore Error:',
    JSON.stringify({
      ...errInfo,
      target: getFirebaseTargetInfo(),
    })
  );
  return errInfo;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration: client is offline.');
      return false;
    }
    return true;
  }
}

const utf8ByteEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function getStringUtf8Bytes(value: string | undefined): number {
  if (!value) return 0;
  return utf8ByteEncoder
    ? utf8ByteEncoder.encode(value).length
    : unescape(encodeURIComponent(value)).length;
}

export function isOversizedInlineImage(
  url: string | undefined,
  thresholdBytes = 42000
): boolean {
  if (!url) return false;
  return url.startsWith('data:image/') && getStringUtf8Bytes(url) > thresholdBytes;
}

/**
 * Loads an HTMLImageElement from a File using object URL with FileReader fallback.
 */
function loadImageElementFromFile(file: File): Promise<{
  img: HTMLImageElement;
  cleanup: () => void;
}> {
  return new Promise((resolve, reject) => {
    const objectUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : '';

    const loadViaFileReader = () => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => resolve({ img, cleanup: () => {} });
        img.onerror = () =>
          reject(new Error('ไม่สามารถเปิดไฟล์รูปภาพนี้ได้ กรุณาใช้ไฟล์ JPG หรือ PNG'));
        img.src = String(reader.result || '');
      };
      reader.onerror = () =>
        reject(new Error('ไม่สามารถอ่านไฟล์รูปภาพจากเครื่องได้ กรุณาลองเลือกไฟล์ใหม่อีกครั้ง'));
      reader.readAsDataURL(file);
    };

    if (!objectUrl) {
      loadViaFileReader();
      return;
    }

    const img = new Image();
    img.onload = () =>
      resolve({
        img,
        cleanup: () => {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // ignore
          }
        },
      });
    img.onerror = () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
      loadViaFileReader();
    };
    img.src = objectUrl;
  });
}

function loadImageElementFromSrc(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith('data:') && !src.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('ไม่สามารถอ่านข้อมูลรูปภาพเดิมเพื่อปรับขนาดได้'));
    img.src = src;
  });
}

function encodeCanvasCompact(
  source: HTMLImageElement | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
  maxWidth: number,
  quality: number
): { canvas: HTMLCanvasElement; dataUrl: string; bytes: number } {
  const scale = Math.min(1, maxWidth / Math.max(1, srcWidth));
  const targetW = Math.max(1, Math.round(srcWidth * scale));
  const targetH = Math.max(1, Math.round(srcHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('เบราว์เซอร์ไม่รองรับการประมวลผลรูปภาพ');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(source, 0, 0, targetW, targetH);

  const jpegUrl = canvas.toDataURL('image/jpeg', quality);
  const webpUrl = canvas.toDataURL('image/webp', quality);
  const jpegBytes = getStringUtf8Bytes(jpegUrl);
  const webpBytes = getStringUtf8Bytes(webpUrl);
  const bestUrl =
    webpUrl.startsWith('data:image/webp') && webpBytes > 0 && webpBytes < jpegBytes
      ? webpUrl
      : jpegUrl;
  return { canvas, dataUrl: bestUrl, bytes: Math.min(jpegBytes, webpBytes || jpegBytes) };
}

function encodeImageUnderByteLimit(
  img: HTMLImageElement,
  maxBytes: number,
  preferredMaxWidth = 960,
  preferredQuality = 0.76
): { dataUrl: string; bytes: number } {
  const srcW = Math.max(1, img.naturalWidth || img.width || 1);
  const srcH = Math.max(1, img.naturalHeight || img.height || 1);

  const ladder: Array<[number, number]> = [
    [preferredMaxWidth, preferredQuality],
    [760, Math.min(preferredQuality, 0.68)],
    [600, Math.min(preferredQuality, 0.6)],
    [480, Math.min(preferredQuality, 0.52)],
    [380, Math.min(preferredQuality, 0.44)],
    [300, Math.min(preferredQuality, 0.36)],
    [240, Math.min(preferredQuality, 0.3)],
    [180, Math.min(preferredQuality, 0.25)],
  ];

  let currentSource: HTMLImageElement | HTMLCanvasElement = img;
  let currentW = srcW;
  let currentH = srcH;
  let lastResult = { dataUrl: '', bytes: Number.MAX_SAFE_INTEGER };

  for (const [w, q] of ladder) {
    const res = encodeCanvasCompact(currentSource, currentW, currentH, w, q);
    lastResult = { dataUrl: res.dataUrl, bytes: res.bytes };
    if (res.bytes > 0 && res.bytes <= maxBytes) {
      return lastResult;
    }
    currentSource = res.canvas;
    currentW = res.canvas.width;
    currentH = res.canvas.height;
  }

  // Final aggressive safeguard loop so Data URL NEVER exceeds Firestore limits
  let safetyW = Math.max(96, Math.round(currentW * 0.8));
  let safetyQ = 0.24;
  for (let i = 0; i < 4 && lastResult.bytes > maxBytes; i++) {
    const res = encodeCanvasCompact(currentSource, currentW, currentH, safetyW, safetyQ);
    lastResult = { dataUrl: res.dataUrl, bytes: res.bytes };
    if (res.bytes <= maxBytes) break;
    currentSource = res.canvas;
    currentW = res.canvas.width;
    currentH = res.canvas.height;
    safetyW = Math.max(72, Math.round(safetyW * 0.78));
    safetyQ = Math.max(0.18, safetyQ - 0.03);
  }

  return lastResult;
}

export async function compressImageFileToLimit(
  file: File,
  maxBytes = 42000
): Promise<string> {
  const { img, cleanup } = await loadImageElementFromFile(file);
  try {
    return encodeImageUnderByteLimit(img, maxBytes).dataUrl;
  } finally {
    cleanup();
  }
}

/**
 * Re-encodes any existing inline image Data URL (or oversized image) cleanly using Canvas
 * so that both newly uploaded receipts and legacy database images stay under `maxBytes`.
 * Never truncates base64 text.
 */
export async function ensureImageUrlWithinLimit(
  urlOrDataUrl: string | undefined,
  maxBytes = 42000,
  preferredMaxWidth = 640,
  preferredQuality = 0.64
): Promise<{
  url: string;
  beforeBytes: number;
  afterBytes: number;
  reencoded: boolean;
}> {
  const trimmed = (urlOrDataUrl || '').trim();
  if (!trimmed) {
    return { url: '', beforeBytes: 0, afterBytes: 0, reencoded: false };
  }

  const beforeBytes = getStringUtf8Bytes(trimmed);

  if (trimmed.startsWith('data:image/')) {
    if (beforeBytes <= maxBytes && beforeBytes <= 58000) {
      return { url: trimmed, beforeBytes, afterBytes: beforeBytes, reencoded: false };
    }
    try {
      const img = await loadImageElementFromSrc(trimmed);
      const effectiveLimit = Math.min(maxBytes, 58000);
      const { dataUrl, bytes } = encodeImageUnderByteLimit(
        img,
        effectiveLimit,
        preferredMaxWidth,
        preferredQuality
      );
      if (dataUrl && bytes > 0 && bytes <= 58000) {
        return {
          url: dataUrl,
          beforeBytes,
          afterBytes: bytes,
          reencoded: true,
        };
      }
      return { url: '', beforeBytes, afterBytes: 0, reencoded: true };
    } catch {
      // Legacy image might have been corrupted earlier; avoid throwing if <= 58KB
      if (beforeBytes <= 58000) {
        return { url: trimmed, beforeBytes, afterBytes: beforeBytes, reencoded: false };
      }
      return { url: '', beforeBytes, afterBytes: 0, reencoded: true };
    }
  }

  // Remote HTTPS Storage URLs are short links (< 2KB)
  if (beforeBytes <= 58000) {
    return { url: trimmed, beforeBytes, afterBytes: beforeBytes, reencoded: false };
  }

  return { url: '', beforeBytes, afterBytes: 0, reencoded: true };
}

async function prepareUploadBlob(file: File): Promise<Blob | File> {
  if (!file.type.startsWith('image/') || file.size <= 350 * 1024) {
    return file;
  }
  try {
    const { img, cleanup } = await loadImageElementFromFile(file);
    try {
      const srcW = Math.max(1, img.naturalWidth || img.width);
      const srcH = Math.max(1, img.naturalHeight || img.height);
      const { canvas } = encodeCanvasCompact(img, srcW, srcH, 1280, 0.78);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/webp', 0.78)
      );
      if (blob && blob.size > 0 && blob.size < file.size) {
        return blob;
      }
    } finally {
      cleanup();
    }
  } catch {
    // Fall back to original file
  }
  return file;
}

export async function uploadAssetFile(
  storagePath: string,
  file: File,
  onProgress?: (pct: number) => void
): Promise<string> {
  try {
    const payloadBlob = await prepareUploadBlob(file);
    const storageRef = ref(storage, storagePath);
    const task = uploadBytesResumable(storageRef, payloadBlob);

    const url = await new Promise<string>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        try {
          task.cancel();
        } catch {
          // ignore
        }
        reject(new Error('Storage upload timeout'));
      }, 9000);

      task.on(
        'state_changed',
        (snapshot) => {
          if (onProgress && snapshot.totalBytes > 0) {
            onProgress(Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100));
          }
        },
        (err) => {
          window.clearTimeout(timeout);
          reject(err);
        },
        async () => {
          window.clearTimeout(timeout);
          try {
            const downloadUrl = await getDownloadURL(task.snapshot.ref);
            resolve(downloadUrl);
          } catch (e) {
            reject(e);
          }
        }
      );
    });
    return url;
  } catch {
    // Fallback to byte-guaranteed compressed WebP/JPEG Data URL if Storage bucket is restricted or slow
    if (file.type.startsWith('image/')) {
      return await compressImageFileToLimit(file, 42000);
    }
    throw new Error('ไม่สามารถอัปโหลดไฟล์ไปยัง Firebase Storage ได้ กรุณาตรวจสอบสิทธิ์ Storage Bucket');
  }
}

export interface StorageAssetItem {
  name: string;
  fullPath: string;
  folder: string;
  sizeBytes: number;
  contentType: string;
  timeCreated: string;
  updated: string;
  downloadUrl: string;
}

export interface StorageScanResult {
  available: boolean;
  error?: string;
  files: StorageAssetItem[];
  totalBytes: number;
}

async function collectFolderFiles(
  folderPath: string,
  bucket: StorageAssetItem[],
  depth = 0
): Promise<void> {
  if (depth > 3) return;
  const folderRef = ref(storage, folderPath);
  const res = await listAll(folderRef);

  await Promise.all(
    res.items.map(async (itemRef) => {
      try {
        const [meta, downloadUrl] = await Promise.all([
          getMetadata(itemRef),
          getDownloadURL(itemRef).catch(() => ''),
        ]);
        bucket.push({
          name: itemRef.name,
          fullPath: itemRef.fullPath,
          folder: folderPath.split('/')[0] || 'root',
          sizeBytes: Number(meta.size) || 0,
          contentType: meta.contentType || 'application/octet-stream',
          timeCreated: meta.timeCreated || '',
          updated: meta.updated || '',
          downloadUrl,
        });
      } catch {
        // Skip unreadable individual object metadata
      }
    })
  );

  for (const prefixRef of res.prefixes) {
    await collectFolderFiles(prefixRef.fullPath, bucket, depth + 1);
  }
}

export async function listStorageUsage(): Promise<StorageScanResult> {
  const folders = ['expense_receipts', 'emergency_cash', 'company_assets'];
  const collected: StorageAssetItem[] = [];
  let hadPermissionError = false;
  let lastError = '';

  for (const folder of folders) {
    try {
      await collectFolderFiles(folder, collected);
    } catch (err) {
      hadPermissionError = true;
      lastError = err instanceof Error ? err.message : 'Storage access restricted';
    }
  }

  if (hadPermissionError && collected.length === 0) {
    return {
      available: false,
      error: lastError,
      files: [],
      totalBytes: 0,
    };
  }

  const totalBytes = collected.reduce((sum, f) => sum + f.sizeBytes, 0);
  return {
    available: true,
    files: collected.sort((a, b) => b.sizeBytes - a.sizeBytes),
    totalBytes,
  };
}

export async function deleteStorageFile(fullPathOrUrl: string): Promise<boolean> {
  if (!fullPathOrUrl || fullPathOrUrl.startsWith('data:')) return false;
  try {
    const fileRef = ref(storage, fullPathOrUrl);
    await deleteObject(fileRef);
    return true;
  } catch (err) {
    console.warn('Could not delete Storage file:', err);
    return false;
  }
}

