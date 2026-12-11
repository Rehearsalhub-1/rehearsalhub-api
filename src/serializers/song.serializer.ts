import { broadcast } from '../ws/wsServer';

/**
 * Returns true only for strings that are genuine playable audio URLs or upload paths.
 * Prevents internal metadata values like "unheard", "heard", or "zone-001" from being
 * mistaken for an audio track URL.
 */
export function isPlayableAudioUrl(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('file://')
  );
}

/**
 * Extracts a canonical primary audio URL and stem map across all legacy and current field formats.
 */
export function resolveAudio(song: any): { audioUrl: string; audioUrls: Record<string, string> } {
  const urlsObj: Record<string, string> = {};
  if (song.audioUrls && typeof song.audioUrls === 'object' && !Array.isArray(song.audioUrls)) {
    Object.assign(urlsObj, song.audioUrls);
  }
  if (song.audio_urls && typeof song.audio_urls === 'object' && !Array.isArray(song.audio_urls)) {
    Object.assign(urlsObj, song.audio_urls);
  }
  if (isPlayableAudioUrl(song.sopranoUrl || song.soprano_url)) urlsObj.soprano = (song.sopranoUrl || song.soprano_url).trim();
  if (isPlayableAudioUrl(song.altoUrl || song.alto_url)) urlsObj.alto = (song.altoUrl || song.alto_url).trim();
  if (isPlayableAudioUrl(song.tenorUrl || song.tenor_url)) urlsObj.tenor = (song.tenorUrl || song.tenor_url).trim();
  if (isPlayableAudioUrl(song.bassUrl || song.bass_url)) urlsObj.bass = (song.bassUrl || song.bass_url).trim();
  if (isPlayableAudioUrl(song.leadVocalUrl || song.lead_vocal_url)) urlsObj.lead = (song.leadVocalUrl || song.lead_vocal_url).trim();
  if (isPlayableAudioUrl(song.instrumentalUrl || song.instrumental_url)) urlsObj.instrumental = (song.instrumentalUrl || song.instrumental_url).trim();

  // Scrub corrupted non-URL values (e.g. "unheard", "heard", "zone-001") from non-metadata keys
  for (const [k, v] of Object.entries(urlsObj)) {
    if (!k.startsWith('_') && !isPlayableAudioUrl(v)) {
      delete urlsObj[k];
    }
  }

  const orderedCandidates = [
    song.audioFile,
    song.audio_file,
    song.audioUrl,
    song.audio_url,
    song.url,
    urlsObj.full,
    urlsObj.main,
    urlsObj.master,
    urlsObj.lead,
    urlsObj.soprano,
    urlsObj.tenor,
    urlsObj.alto,
    ...Object.entries(urlsObj)
      .filter(([k]) => !k.startsWith('_'))
      .map(([, v]) => v),
  ];

  const firstValid = orderedCandidates.find(isPlayableAudioUrl);
  const audio = firstValid ? firstValid.trim() : '';

  if (audio && !isPlayableAudioUrl(urlsObj.full)) {
    urlsObj.full = audio;
  }

  return { audioUrl: audio, audioUrls: urlsObj };
}

export function isConductorGuideText(text: string | null | undefined): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes('harmony') ||
    lower.includes('harmonies') ||
    lower.includes('unison') ||
    lower.includes('verse 1') ||
    lower.includes('verse 2') ||
    lower.includes('modulate') ||
    lower.includes('modulation') ||
    lower.includes('coda') ||
    lower.includes('refrain') ||
    lower.includes('prechorus') ||
    lower.includes('pre-chorus') ||
    lower.includes('turnaround') ||
    lower.includes('interlude') ||
    (lower.includes('<div') && lower.includes('solo'))
  );
}

/**
 * Formats a Prisma `Song` record into the canonical API response payload
 * consumed by the Web Portal, Mobile Singer App, and Mobile Admin App.
 */
export function shapeSong(song: any) {
  const { audioUrl, audioUrls } = resolveAudio(song);

  const programSongs = song.programSongs || [];
  const primaryProgramSong = programSongs.length > 0 ? programSongs[0] : null;
  const primaryProgram = primaryProgramSong?.program || null;
  const programId = primaryProgram?.id || song.programId || null;
  const programName = primaryProgram?.name || song.program || null;

  const rawSolfas = song.solfas || '';
  const rawConductor = song.conductor || '';
  const rawConductorGuide = song.conductorGuide || '';

  const isGuideInSolfas = isConductorGuideText(rawSolfas);
  const resolvedConductorGuide = isGuideInSolfas
    ? rawSolfas
    : (rawConductorGuide || (isConductorGuideText(rawConductor) ? rawConductor : ''));
  const resolvedConductorPerson = isConductorGuideText(rawConductor) ? '' : rawConductor;
  const resolvedSolfa = isGuideInSolfas ? '' : rawSolfas;

  const leadSingerRole = song.roleAssignments?.find(
    (r: any) => r.role === 'LEAD_SINGER' || r.role === 'lead_singer'
  );
  let resolvedLeadSinger = song.leadSinger || '';
  if (leadSingerRole?.user) {
    const u = leadSingerRole.user;
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.name || u.email;
    if (name) resolvedLeadSinger = name;
  }
  if (!resolvedLeadSinger) resolvedLeadSinger = 'Loveworld Singers';

  const isHeard = Boolean(
    song.status === 'heard' ||
    (song.audioUrls as any)?._isHeard === true ||
    (song.status === 'live' && (song.audioUrls as any)?._preLiveStatus === 'heard')
  );

  const isHQOnly = Boolean(
    song.status === 'hq_only' ||
    (song.audioUrls as any)?._isHQOnly ||
    (song as any).isHQOnly ||
    (song as any).isHqOnly
  );

  const customParts = (() => {
    const fromAudioUrls = (song.audioUrls as any)?._customParts;
    if (Array.isArray(fromAudioUrls) && fromAudioUrls.length > 0) return fromAudioUrls;
    if (Array.isArray(song.customParts) && song.customParts.length > 0) return song.customParts;
    if (song.customParts && typeof song.customParts === 'object') return Object.keys(song.customParts);
    const standardStems = new Set(['full', 'soprano', 'alto', 'tenor', 'bass', 'lead', 'instrumental', 'main', 'master']);
    const rawObj = (song.audioUrls && typeof song.audioUrls === 'object') ? song.audioUrls : {};
    const customKeys = Object.keys(rawObj).filter(k => !k.startsWith('_') && !standardStems.has(k.toLowerCase()));
    return customKeys.length > 0 ? customKeys : [];
  })();

  let commentsList: any[] = [];
  const rawComments = song.comments;
  if (Array.isArray(rawComments)) {
    commentsList = rawComments;
  } else if (typeof rawComments === 'string' && rawComments.trim().length > 0) {
    const trimmed = rawComments.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        commentsList = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        commentsList = [{ id: `comment-${song.id}`, text: trimmed, date: song.updatedAt || song.createdAt, author: 'Coordinator' }];
      }
    } else {
      commentsList = [{ id: `comment-${song.id}`, text: trimmed, date: song.updatedAt || song.createdAt, author: 'Coordinator' }];
    }
  }

  if (commentsList.length === 0 && song.notes) {
    commentsList = [{ id: `comment-${song.id}`, text: song.notes, date: song.updatedAt || song.createdAt, author: 'Coordinator' }];
  }

  const latestComment = commentsList.length > 0 ? commentsList[commentsList.length - 1] : null;
  const commentText =
    song.notes ||
    (latestComment
      ? (typeof latestComment === 'string'
        ? latestComment
        : (latestComment.text || latestComment.comment || latestComment.content || ''))
      : '');
  const commentAudio = latestComment?.audioUrl || (song as any).coordinatorAudioUrl || '';

  const organizationId = song.organizationId || primaryProgram?.organizationId || (song.audioUrls as any)?._liveZoneId || null;
  const groupId = song.groupId || primaryProgram?.groupId || (song.audioUrls as any)?._liveGroupId || null;
  const isLiveActive = Boolean(song.status === 'live' && song.isActive !== false);

  return {
    id: song.id,
    praiseNightId: programId,
    programId,
    program: programName,
    programName,
    programBannerImage: primaryProgram?.bannerImage || null,
    order: song.order !== undefined ? song.order : (primaryProgramSong?.order ?? null),
    title: song.title || 'Untitled Song',
    key: song.key || null,
    tempo: song.tempo || null,
    lyrics: song.lyrics || '',
    karaokeLrcText: song.lyrics || '',
    lrcText: song.lyrics || '',
    syncedLyricsText: song.lyrics || '',
    solfas: resolvedSolfa,
    solfa: resolvedSolfa,
    writer: song.writer || '',
    leadSinger: resolvedLeadSinger,
    conductor: resolvedConductorPerson,
    conductorGuide: resolvedConductorGuide,
    conductorDocUrl: (song.audioUrls as any)?._conductorDocUrl || (song as any).conductorDocUrl || null,
    drummer: song.drummer || '',
    leadKeyboardist: song.leadKeyboardist || '',
    leadGuitarist: song.leadGuitarist || '',
    bassGuitarist: song.bassGuitarist || '',
    audioFile: audioUrl,
    audioUrl,
    audioUrls: Object.keys(audioUrls).length > 0 ? audioUrls : (audioUrl ? { full: audioUrl } : null),
    customParts,
    imageUrl: song.imageUrl || (song as any).image_url || null,
    image: song.imageUrl || (song as any).image_url || null,
    category: song.category || null,
    categories:
      Array.isArray((song.audioUrls as any)?._categories) && (song.audioUrls as any)._categories.length > 0
        ? (song.audioUrls as any)._categories
        : (Array.isArray(song.categories) && song.categories.length > 0
          ? song.categories
          : (song.category ? [song.category] : [])),
    status: song.status || 'active',
    isHeard,
    heard: isHeard,
    isMaster: Boolean(song.isMaster),
    isMinistered: Boolean(song.isMinistered),
    isHQOnly,
    is_hq_only: isHQOnly,
    isHqOnly: isHQOnly,
    scope: (song.status === 'hq_only' || (song.audioUrls as any)?._isHQOnly) ? 'hq' : 'global',
    rehearsalCount: Math.max(0, parseInt((song.rehearsalCount ?? (song as any).rehearsal_count) as any, 10) || 0),
    organizationId,
    zoneId: organizationId,
    groupId,
    subGroupId: groupId,
    isActive: isLiveActive,
    isLive: isLiveActive,
    comments: commentsList,
    notes: commentText,
    coordinatorComment: commentText,
    coordinatorAudioUrl: commentAudio,
    createdAt: song.createdAt,
    updatedAt: song.updatedAt,
  };
}

export function formatSong(song: any) {
  return shapeSong(song);
}

/**
 * Broadcasts lightweight song metadata updates to zone/program subscribers,
 * while sending the full song payload on the `live_song` channel when live.
 */
export function broadcastSongUpdate(
  songId: string,
  formatted: any,
  isLive?: boolean,
  contextZoneId?: string | null,
  contextChurchId?: string | null
) {
  const targetZoneId = formatted.organizationId || formatted.zoneId || contextZoneId || null;
  const targetChurchId = formatted.groupId || formatted.subGroupId || contextChurchId || null;
  const effectiveFilterZoneId = targetZoneId || (formatted.scope === 'global' ? null : 'zone-001');
  const filter = (effectiveFilterZoneId || targetChurchId) ? { targetZoneId: effectiveFilterZoneId, targetChurchId } : undefined;

  const changeEvent = {
    id: songId,
    _id: songId,
    status: formatted.status,
    isActive: formatted.isActive,
    updatedAt: formatted.updatedAt || new Date().toISOString(),
    zoneId: effectiveFilterZoneId,
    programId: formatted.programId || null,
    praiseNightId: formatted.praiseNightId || null,
    title: formatted.title,
    leadSinger: formatted.leadSinger,
    writer: formatted.writer,
    conductor: formatted.conductor,
    conductorDocUrl: formatted.conductorDocUrl || null,
    key: formatted.key,
    tempo: formatted.tempo,
    category: formatted.category,
    categories: formatted.categories,
    comments: formatted.comments,
    notes: formatted.notes,
    coordinatorComment: formatted.coordinatorComment,
    history: formatted.history,
    leadKeyboardist: formatted.leadKeyboardist,
    drummer: formatted.drummer,
    leadGuitarist: formatted.leadGuitarist,
    rehearsalCount: formatted.rehearsalCount,
  };

  broadcast('song', 'all', changeEvent, filter);
  broadcast('songs', 'all', changeEvent, filter);
  broadcast('song', songId, changeEvent);
  broadcast('songs_changed', 'all', changeEvent, filter);

  if (formatted.programId) {
    broadcast('song', String(formatted.programId), changeEvent, filter);
    broadcast('songs_changed', String(formatted.programId), changeEvent, filter);
  }
  if (formatted.praiseNightId && String(formatted.praiseNightId) !== String(formatted.programId)) {
    broadcast('song', String(formatted.praiseNightId), changeEvent, filter);
    broadcast('songs_changed', String(formatted.praiseNightId), changeEvent, filter);
  }

  const isNowLive = isLive !== undefined ? isLive : (formatted.status === 'live' && formatted.isActive);
  const livePayload = isNowLive
    ? { ...formatted, organizationId: effectiveFilterZoneId, zoneId: effectiveFilterZoneId }
    : { id: songId, status: formatted.status, isActive: false, organizationId: effectiveFilterZoneId, zoneId: effectiveFilterZoneId };
  broadcast('live_song', 'all', livePayload, filter);
}

