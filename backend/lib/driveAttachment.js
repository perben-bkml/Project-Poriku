import { createHash } from "node:crypto";

// Drive webViewLink can use either .../file/d/<id>/view or .../open?id=<id>.
export function driveFileIdFromLink(link) {
    const value = String(link ?? "").trim();
    if (!value) return null;
    return value.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1]
        || value.match(/[?&]id=([a-zA-Z0-9_-]+)/)?.[1]
        || null;
}

export function hasAttachmentCellValue(cell, name, url) {
    const runs = cell?.textFormatRuns;
    return Boolean(url && cell?.userEnteredValue?.stringValue === name
        && runs?.length === 1 && (runs[0].startIndex ?? 0) === 0
        && runs[0].format?.link?.uri === url);
}

// Only consider the attachment already linked to this record. Files in other folders
// or without a Drive-provided checksum follow the existing upload path.
export async function driveAttachmentMatches(drive, fileId, folderId, upload, name) {
    if (!fileId || !folderId || !upload) return false;
    try {
        const { data } = await drive.files.get({
            fileId,
            fields: "name,mimeType,parents,sha256Checksum,size,trashed",
            supportsAllDrives: true,
        }, { retry: false, timeout: 3000 });
        return data.trashed === false
            && data.parents?.includes(folderId)
            && data.name === name
            && data.mimeType === upload.mimetype
            && String(data.size) === String(upload.buffer.length)
            && Boolean(data.sha256Checksum)
            && data.sha256Checksum === createHash("sha256").update(upload.buffer).digest("hex");
    } catch {
        // The optional lookup must not prevent a valid replacement from being uploaded.
        return false;
    }
}
