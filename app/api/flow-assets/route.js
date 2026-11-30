import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { adminClient, requireUser } from '../supabase';

export const dynamic = 'force-dynamic';

const mediaTypes = {
  'image/jpeg': { kind: 'image', extension: 'jpg', maxBytes: 5 * 1024 * 1024 },
  'image/png': { kind: 'image', extension: 'png', maxBytes: 5 * 1024 * 1024 },
  'video/mp4': { kind: 'video', extension: 'mp4', maxBytes: 70 * 1024 * 1024 },
  'audio/ogg': { kind: 'voice', extension: 'ogg', maxBytes: 16 * 1024 * 1024 },
  'application/pdf': { kind: 'document', extension: 'pdf', maxBytes: 25 * 1024 * 1024 },
};

export async function POST(request) {
  try {
    const user = await requireUser();
    const { contentType, size } = await request.json();
    const media = mediaTypes[String(contentType || '').toLowerCase()];
    if (!media) return NextResponse.json({ error: 'Use JPG, PNG, vídeo MP4, áudio OGG/Opus ou PDF.' }, { status: 400 });
    if (!Number.isFinite(Number(size)) || Number(size) < 1 || Number(size) > media.maxBytes) {
      const limit = media.kind === 'video' ? '70 MB' : media.kind === 'voice' ? '16 MB' : media.kind === 'document' ? '25 MB' : '5 MB';
      return NextResponse.json({ error: `O arquivo deve ter no máximo ${limit}.` }, { status: 400 });
    }

    const path = `${user.id}/flow-media/${randomUUID()}.${media.extension}`;
    const { data, error } = await adminClient().storage.from('video-inputs').createSignedUploadUrl(path);
    if (error || !data?.token) throw error || new Error('Não foi possível preparar o upload.');
    return NextResponse.json({ path, token: data.token, mediaType: media.kind, maxBytes: media.maxBytes });
  } catch (error) {
    return NextResponse.json({ error: error.message || 'Não foi possível preparar o upload.' }, { status: 401 });
  }
}
