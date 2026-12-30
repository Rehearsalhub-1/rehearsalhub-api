import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanMediaDisplayTitle,
  deriveYouTubeThumbnail,
  extractYouTubeId,
  inferEffectiveMediaType,
} from '../src/services/mediaClassification.logic';

test('extractYouTubeId and deriveYouTubeThumbnail handle embed, watch, and youtu.be URLs', () => {
  assert.equal(
    extractYouTubeId('https://www.youtube.com/embed/pqX-6o2OZI0'),
    'pqX-6o2OZI0'
  );
  assert.equal(
    extractYouTubeId('https://youtu.be/pqX-6o2OZI0?si=abc123'),
    'pqX-6o2OZI0'
  );
  assert.equal(
    deriveYouTubeThumbnail('https://www.youtube.com/watch?v=pqX-6o2OZI0'),
    'https://img.youtube.com/vi/pqX-6o2OZI0/hqdefault.jpg'
  );
});

test('inferEffectiveMediaType accurately classifies real video rows while excluding audio, PDFs, and images', () => {
  // YouTube embed saved with legacy default type AUDIO
  assert.equal(
    inferEffectiveMediaType({
      title: 'KING OF ETERNITY',
      url: 'https://www.youtube.com/embed/pqX-6o2OZI0',
      type: 'AUDIO',
      folder: 'general',
    }),
    'video'
  );

  // MP4 uploaded into video folder with legacy default type AUDIO
  assert.equal(
    inferEffectiveMediaType({
      title: 'ENTHRONED_TO_REIGN_audio.mp4',
      url: 'https://pub-cb76.r2.dev/zone_media_assets/general/voznd9dfb9zrjld9cd3a.mp4',
      type: 'AUDIO',
      folder: 'video',
      mimeType: 'mp4',
    }),
    'video'
  );

  // Standard MP4 rehearsal video
  assert.equal(
    inferEffectiveMediaType({
      title: 'Be Free - Rozey (SOP & BAND).mp4',
      url: 'https://pub-cb76.r2.dev/zones/zone-001/general/be_free.mp4',
      type: 'video',
      folder: 'video',
      mimeType: 'mp4',
    }),
    'video'
  );

  // Audio webm recording must stay audio, NOT video
  assert.equal(
    inferEffectiveMediaType({
      title: 'new_recording_2026-08-31.webm',
      url: 'https://pub-cb76.r2.dev/zones/zone-001/media/general/zjj5.webm',
      type: 'AUDIO',
      folder: 'general',
      mimeType: 'audio/webm',
    }),
    'audio'
  );

  // M4A audio file whose title contains .mp4.m4a must stay audio, NOT video
  assert.equal(
    inferEffectiveMediaType({
      title: 'my precious lord.mp4.m4a',
      url: 'https://pub-cb76.r2.dev/zone_media_assets/general/j5y3.mp4',
      type: 'AUDIO',
      folder: 'audio',
      mimeType: 'm4a',
    }),
    'audio'
  );

  // PDFs and images must never leak into videos
  assert.equal(
    inferEffectiveMediaType({
      title: 'The Child is God.PDF',
      url: 'https://pub-cb76.r2.dev/zones/zone-001/rehearsals/the_child_is_god.PDF',
      type: 'document',
    }),
    'document'
  );
  assert.equal(
    inferEffectiveMediaType({
      title: 'praise-night-30.png',
      url: 'https://pub-cb76.r2.dev/zones/zone-001/rehearsals/praise-night-30.png',
      type: 'image',
    }),
    'image'
  );
});

test('cleanMediaDisplayTitle strips file extensions, random hashes, and _audio artifacts cleanly', () => {
  assert.equal(
    cleanMediaDisplayTitle('Be Free - Rozey (TENOR & BAND).mp4'),
    'Be Free - Rozey (TENOR & BAND)'
  );
  assert.equal(
    cleanMediaDisplayTitle('ENTHRONED_TO_REIGN_audio.mp4'),
    'ENTHRONED TO REIGN'
  );
  assert.match(
    cleanMediaDisplayTitle('hes0zigzjvyoixt6hkam.mp4', '2026-06-09T15:01:24.034Z'),
    /^Rehearsal Video Jun 9, 2026$/
  );
});
