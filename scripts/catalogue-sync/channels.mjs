/**
 * The 9 registry channels mirrored by the catalogue sync.
 *
 * Single source of truth for the fetcher (scripts/catalogue-sync/
 * sync.mjs). Ids/titles/handles match APP_REGISTRY_CHANNELS in
 * src/features/channels/channelsService.ts and the seed that V1 of
 * migration 0020 carried; in V2 the fetcher — not the SQL — owns this
 * list, and upserts these rows into public.catalogue_channels.
 *
 * uploadsPlaylistId is derived, never stored here: a channel's uploads
 * playlist id is 'UU' + the channel id without its 'UC' prefix.
 */
export const CHANNELS = [
  {
    id: 'UCu7xpk9fOQRs4AvYEOakBfg',
    title: 'BHAI GURSHARAN SINGH JI (OFFICIAL CHANNEL)',
    handle: '@bhaigursharansinghjiofficial',
    avatarUrl:
      'https://yt3.ggpht.com/aa4URDxgf29D7bnSdRkNL48jRC5TXnKzF1ATzEJDzUTK4xwA_2AWle4BuyUwGVvGdZ5abubvU9A=s800-c-k-c0x00ffffff-no-rj',
  },
  {
    id: 'UCsWEj3uf31iAF_STEvO3A2A',
    title: 'AMRITVELA TRUST LIVE',
    handle: '@amritvelatrustlive',
    avatarUrl:
      'https://yt3.ggpht.com/ytc/AIdro_k7dgqAeQymKcAsj_4rdnj0t1cpZh8KQuLDb-w7mx2vfg=s800-c-k-c0x00ffffff-no-rj',
  },
  {
    id: 'UCvo6eEtGT5LehydhnMo5sKw',
    title: 'AMRITVELA TRUST',
    handle: '@amritvelatrust',
    avatarUrl:
      'https://yt3.ggpht.com/_GckLylx9mHDChMZsYZ-IcC3CiIvIazgNNR5_1dhKXFU6ZG1ahEPVCDurtqldr7YtyrStkSLOg=s800-c-k-c0x00ffffff-no-rj',
  },
  {
    id: 'UCUTxhep53boGW8XTX7hEU5Q',
    title: 'Sakhiyan - Bhai Gursharan Singh Ji',
    handle: '@sakhiyanbhaigursharansinghji',
    avatarUrl: null,
  },
  {
    id: 'UCYn6UEtQ771a_OWSiNBoG8w',
    title: 'SGPC, Sri Amritsar (Darbar Sahib Live)',
    handle: '@SGPCSriAmritsar',
    avatarUrl: null,
  },
  {
    id: 'UCA1Jqo-WXVuMgs4WcD5f5Yw',
    title: 'Gurdwara Bangla Sahib Ji',
    handle: '@gurdwarabanglasahib1313',
    avatarUrl: null,
  },
  {
    id: 'UCCn_noM0Hgi-IJ456T8w7RQ',
    title: 'Takhat Sachkhand Sri Hazur Sahib Live',
    handle: null,
    avatarUrl: null,
  },
  {
    id: 'UC2AHnxSbmtaKrk74noBMv-Q',
    title: 'Amritvela TV',
    handle: '@AmritvelaTV',
    avatarUrl: null,
  },
  {
    id: 'UC1wecYlMxn33DPHrhHHUyVw',
    title: 'Bhai Guriqbal Singh Ji Official Channel',
    handle: '@bhaiguriqbalsinghofficial',
    avatarUrl: null,
  },
];

export function uploadsPlaylistId(channelId) {
  return 'UU' + channelId.slice(2);
}
