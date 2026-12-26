import { createHash } from "node:crypto";

// Only consider the attachment already linked to this record. Files in other folders
// or without a Drive-provided checksum follow the existing upload path.
export async function driveAttachmentMatches(drive, fileId, folderId, upload, name) {
    if (!fileId || !folderId || !upload) return false;
    try {
        const { data } = await drive.files.get({
            fileId,
            fields: "name,mimeType,parents,sha256Checksum,size,trashed",
            supportsAllDrives: true,
        });
        return data.trashed === false
            && data.parents?.includes(folderId)
            && data.name === name
            && data.mimeType === upload.mimetype
            && String(data.size) === String(upload.buffer.length)
            && data.sha256Checksum === createHash("sha256").update(upload.buffer).digest("hex");
    } catch {
        // The optional lookup must not prevent a valid replacement from being uploaded.
        return false;
    }
}
