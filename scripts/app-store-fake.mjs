// App Store Connect for the tests of scripts/app-store.mjs and
// app-store-release.mjs: its answers, recorded from the examples in Apple's
// documentation, by a stand-in that changes as the scripts write to it.
import assert from 'node:assert/strict';

const SPECS = [
  { specId: 'medium', w: 1206, h: 2622, group: 'IPHONE_DYNAMIC_ISLAND_MEDIUM_PROFILE' },
  { specId: 'large', w: 1320, h: 2868, group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' },
  { specId: 'large-old', w: 1290, h: 2796, group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' },
  { specId: 'pad', w: 2064, h: 2752, group: 'IPAD_LARGE_PROFILE' },
];

// Of the file itself, not worked out by the script: `md5` and `ls -l` on it.
export const VIDEO = { fileName: 'review-video.mp4', fileSize: 3664103, sourceFileChecksum: '1cda02542bd39aa55dd8f6a75f87e410' };

/** App Store Connect with one version in the store and the next one open, its page not filled in yet. */
export function appStoreConnect() {
  const state = {
    app: { type: 'apps', id: 'app-1', attributes: { bundleId: 'ai.ordewell.app', contentRightsDeclaration: null } },
    live: { type: 'appStoreVersions', id: 'version-0', attributes: { versionString: '0.18.0', appVersionState: 'READY_FOR_DISTRIBUTION' } },
    liveText: { type: 'appStoreVersionLocalizations', id: 'version-text-0', attributes: { locale: 'en-US', whatsNew: 'What was new before.' } },
    liveReview: { type: 'appStoreReviewDetails', id: 'review-0', attributes: {} },
    version: { type: 'appStoreVersions', id: 'version-1', attributes: { versionString: '1.0', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'AFTER_APPROVAL', copyright: null } },
    info: { type: 'appInfos', id: 'info-1', attributes: { state: 'PREPARE_FOR_SUBMISSION' }, relationships: { primaryCategory: { data: null }, secondaryCategory: { data: null }, ageRatingDeclaration: { data: { type: 'ageRatingDeclarations', id: 'age-1' } } } },
    age: { type: 'ageRatingDeclarations', id: 'age-1', attributes: {} },
    infoText: { type: 'appInfoLocalizations', id: 'info-text-1', attributes: { locale: 'en-US', name: 'Ordewell' } },
    versionText: { type: 'appStoreVersionLocalizations', id: 'version-text-1', attributes: { locale: 'en-US' } },
    review: { type: 'appStoreReviewDetails', id: 'review-1', attributes: { contactFirstName: 'Ada', contactLastName: 'Example', contactPhone: '+15550100', contactEmail: 'ada@example.com', demoAccountRequired: true } },
    images: [], placements: [], attachments: [], submissions: [], items: [], builds: [],
    // The version every build says it is of.
    buildIsOf: '0.19.0',
    calls: [], uploads: [], refuse: undefined,
  };
  const editable = () => [state.app, state.version, state.info, state.age, state.infoText, state.versionText, state.review, ...state.images, ...state.attachments, ...state.submissions].filter(Boolean);
  let ids = 0;
  const added = (list, prefix, { type, attributes, relationships }, more = {}) => {
    const one = { type, id: `${prefix}-${++ids}`, attributes: { ...attributes, ...more }, relationships };
    list.push(one);
    return one;
  };
  function answer(method, url, body) {
    const path = url.pathname;
    if (method === 'GET') {
      if (path === '/v1/apps') return { data: [{ type: 'apps', id: 'app-0', attributes: { bundleId: 'ai.ordewell.app.other' } }, ...(state.app ? [state.app] : [])] };
      if (path === '/v1/apps/app-1/appStoreVersions') return { data: [state.live, state.version].filter(Boolean) };
      const ofVersion = /^\/v1\/appStoreVersions\/([^/]+)\/build$/.exec(path)?.[1];
      if (ofVersion) return { data: state.builds.find(({ id }) => id === [state.live, state.version].find((one) => one?.id === ofVersion)?.build) ?? null };
      if (path === '/v1/appStoreVersions/version-0/appStoreVersionLocalizations') return { data: [state.liveText] };
      if (path === '/v1/appStoreVersions/version-0/appStoreReviewDetail') return { data: state.liveReview };
      if (path === '/v1/appStoreReviewDetails/review-0/appStoreReviewAttachments') return { data: [] };
      if (path === '/v1/apps/app-1/appInfos') return { data: [state.info], included: [state.age] };
      if (path === '/v1/appInfos/info-1/appInfoLocalizations') return { data: [state.infoText] };
      // Two pages, so the second is asked for too.
      if (path === '/v1/appStoreVersions/version-1/appStoreVersionLocalizations') return url.searchParams.has('cursor') ? { data: [state.versionText] } : { data: [{ type: 'appStoreVersionLocalizations', id: 'it', attributes: { locale: 'it' } }], links: { next: `${url.href}?cursor=2` } };
      if (path === '/v1/appStoreVersions/version-1/appStoreReviewDetail') return state.review ? { data: state.review } : undefined;
      if (path === '/v1/appStoreReviewDetails/review-1/appStoreReviewAttachments') return { data: state.attachments };
      if (path.startsWith('/v1/appStoreReviewAttachments/')) return { data: state.attachments.find(({ id }) => path.endsWith(`/${id}`)) };
      if (path === '/v1/appStoreVersionLocalizations/version-text-1/placements') return { data: state.placements, included: state.images };
      if (path === '/v1/appAssetLibraryRefData') return { data: [{ attributes: {
        imageSpecs: SPECS.map(({ specId, w, h }) => ({ specId, dimensions: { minWidth: w, maxWidth: w, minHeight: h, maxHeight: h }, compatiblePlacementTypes: ['APP_SCREENSHOT', 'IMESSAGE_APP_SCREENSHOT'] })),
        placementTypes: [{ placementTypeId: 'APP_SCREENSHOT', specMappings: [...new Set(SPECS.map(({ group }) => group))].map((group) => ({ placementGroupId: group, specs: SPECS.filter((spec) => spec.group === group).map(({ specId }) => specId) })) }],
      } }] };
      if (path === '/v1/apps/app-1/assetLibrary') return { data: { type: 'appAssetLibraries', id: 'library-1' } };
      if (path === '/v1/appAssetLibraries/library-1/images') return { data: state.images };
      if (path.startsWith('/v1/appAssetLibraryImages/')) return { data: state.images.find(({ id }) => path.endsWith(`/${id}`)) };
      if (path === '/v1/builds') return { data: state.builds.filter(({ attributes }) => attributes.version === url.searchParams.get('filter[version]')), included: [{ type: 'preReleaseVersions', id: 'pre-1', attributes: { version: state.buildIsOf } }] };
      if (path === '/v1/reviewSubmissions') return { data: state.submissions };
      if (/^\/v1\/reviewSubmissions\/[^/]+\/items$/.test(path)) return { data: state.items };
      return undefined;
    }
    const { data } = body ?? {};
    if (method === 'POST') {
      if (path === '/v1/appAssetLibraryImages') return { data: added(state.images, 'image', data, { state: 'AWAITING_UPLOAD', uploadOperations: [
        { method: 'PUT', url: 'https://store.example/part-1', offset: 0, length: 1000, requestHeaders: [{ name: 'Content-Type', value: 'image/png' }] },
        { method: 'PUT', url: 'https://store.example/part-2', offset: 1000, length: data.attributes.fileSize - 1000, requestHeaders: [{ name: 'Content-Type', value: 'image/png' }] },
      ] }) };
      if (path === '/v1/appStoreReviewAttachments') {
        assert.deepEqual(data.relationships, { appStoreReviewDetail: { data: { type: 'appStoreReviewDetails', id: 'review-1' } } });
        const half = Math.ceil(data.attributes.fileSize / 2);
        return { data: added(state.attachments, 'attachment', data, { sourceFileChecksum: null, assetDeliveryState: { state: 'AWAITING_UPLOAD' }, uploadOperations: [
          { method: 'PUT', url: 'https://store.example/video-1', offset: 0, length: half, requestHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] },
          { method: 'PUT', url: 'https://store.example/video-2', offset: half, length: data.attributes.fileSize - half, requestHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] },
        ] }) };
      }
      if (path === '/v1/appAssetLibraryPlacements') {
        assert.equal(state.images.find(({ id }) => id === data.relationships.image.data.id).attributes.state, 'PREPARE_FOR_SUBMISSION', 'a picture is placed once Apple is done with it');
        return { data: added(state.placements, 'placement', data) };
      }
      if (path === '/v1/appAssetLibraryPlacementOrderingRequests') {
        const order = data.relationships.orderedPlacements.data.map(({ id }) => id);
        const mine = ({ attributes }) => attributes.placementGroup === data.attributes.placementGroup;
        assert.deepEqual([...order].sort(), state.placements.filter(mine).map(({ id }) => id).sort(), 'an order names every picture of its place');
        state.placements = [...state.placements.filter((one) => !mine(one)), ...order.map((id) => state.placements.find((one) => one.id === id))];
        return { data };
      }
      if (path === '/v1/appStoreVersions') {
        assert.equal(state.version, undefined, 'Apple takes one open version at a time');
        assert.deepEqual(data.relationships, { app: { data: { type: 'apps', id: 'app-1' } } });
        return { data: state.version = { type: data.type, id: 'version-1', attributes: { ...data.attributes, appVersionState: 'PREPARE_FOR_SUBMISSION' } } };
      }
      if (path === '/v1/appStoreReviewDetails') return { data: state.review = { type: data.type, id: 'review-1', attributes: { ...data.attributes } } };
      if (path === '/v1/reviewSubmissions') return { data: added(state.submissions, 'submission', data, { state: 'READY_FOR_REVIEW' }) };
      if (path === '/v1/reviewSubmissionItems') return { data: added(state.items, 'item', data) };
      return undefined;
    }
    if (method === 'DELETE') {
      for (const list of ['placements', 'attachments']) state[list] = state[list].filter(({ id }) => !path.endsWith(`/${id}`));
      return {};
    }
    if (path === '/v1/appStoreVersions/version-1/relationships/build') {
      state.version.build = data.id;
      return {};
    }
    const one = editable().find(({ type, id }) => path === `/v1/${type}/${id}` && data.type === type && data.id === id);
    if (!one) return undefined;
    if (data.type === 'appStoreReviewAttachments') Object.assign(one.attributes, { sourceFileChecksum: data.attributes.sourceFileChecksum, assetDeliveryState: { state: 'UPLOAD_COMPLETE' } });
    else if (data.attributes?.uploaded) one.attributes.state = 'UPLOAD_COMPLETE';
    else if (data.attributes?.submitted) one.attributes.state = state.version.attributes.appVersionState = 'WAITING_FOR_REVIEW';
    else Object.assign(one.attributes, data.attributes);
    Object.assign(one.relationships ??= {}, data.relationships);
    return { data: one };
  }
  state.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.host === 'store.example') {
      state.uploads.push({ url: href, headers: options.headers, bytes: Buffer.from(options.body) });
      return new Response('');
    }
    assert.equal(url.origin, 'https://api.appstoreconnect.apple.com');
    state.calls.push({ method: options.method, path: url.pathname, authorization: options.headers.authorization, body: options.body && JSON.parse(options.body) });
    const refused = state.refuse?.(options.method, url);
    if (refused) return refused;
    const said = answer(options.method, url, options.body && JSON.parse(options.body));
    return said ? new Response(JSON.stringify(said)) : new Response(JSON.stringify({ errors: [{ title: 'Not found', detail: `There is no ${url.pathname}` }] }), { status: 404 });
  };
  /** Apple takes a moment with a picture or the video: it is done once the script has waited. */
  state.wait = async () => {
    for (const { attributes } of state.images) if (attributes.state === 'UPLOAD_COMPLETE') attributes.state = 'PREPARE_FOR_SUBMISSION';
    for (const { attributes } of state.attachments) if (attributes.assetDeliveryState.state === 'UPLOAD_COMPLETE') attributes.assetDeliveryState = { state: 'COMPLETE' };
  };
  return state;
}
