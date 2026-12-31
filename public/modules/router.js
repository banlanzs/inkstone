/**
 * router.js - Hash-based URL routing for Inkstone
 *
 * Route format:
 *   #/                                                    -> welcome view
 *   #/session/{source}/{projectId}/{sessionId}            -> chat detail
 *   #/timeline                                            -> timeline heatmap
 *   #/stats                                               -> stats (all projects)
 *   #/stats/{projectId}                                   -> stats (specific project)
 *   #/prompts                                             -> prompts library
 *   #/prompts/project/{projectId}                         -> prompts filtered by project
 *   #/prompts/session/{projectId}/{sessionId}             -> prompts filtered by session
 */

window.Router = (function () {
  // Flag to prevent recursive navigation when App calls Router.navigate(),
  // which sets the hash, which fires hashchange, which would call App again.
  let _navigating = false;

  /**
   * Parse a hash string into a structured route object.
   * @param {string} hash - e.g. "#/session/claude/projId/sessId"
   * @returns {{ view: string, source: string|null, projectId: string|null, sessionId: string|null }}
   */
  function parseHash(hash) {
    // Strip leading '#' and optional leading '/'
    const raw = (hash || '').replace(/^#\/?/, '');
    const segments = raw.split('/').filter(Boolean);

    // Default: welcome
    if (segments.length === 0) {
      return { view: 'welcome', source: null, projectId: null, sessionId: null };
    }

    // #/timeline
    if (segments[0] === 'timeline') {
      return { view: 'timeline', source: null, projectId: null, sessionId: null };
    }

    // #/stats  or  #/stats/{projectId}
    if (segments[0] === 'stats') {
      return {
        view: 'stats',
        source: null,
        projectId: segments[1] ? decodeURIComponent(segments[1]) : null,
        sessionId: null,
      };
    }

    // #/prompts  or  #/prompts/project/{projectId}  or  #/prompts/session/{projectId}/{sessionId}
    if (segments[0] === 'prompts') {
      if (segments[1] === 'project' && segments[2]) {
        return { view: 'prompts', source: null, projectId: decodeURIComponent(segments[2]), sessionId: null };
      }
      if (segments[1] === 'session' && segments[2] && segments[3]) {
        return { view: 'prompts', source: null, projectId: decodeURIComponent(segments[2]), sessionId: decodeURIComponent(segments[3]) };
      }
      return { view: 'prompts', source: null, projectId: null, sessionId: null };
    }

    // #/session/{source}/{projectId}/{sessionId}
    if (segments[0] === 'session' && segments[1] && segments[2] && segments[3]) {
      return {
        view: 'session',
        source: decodeURIComponent(segments[1]),
        projectId: decodeURIComponent(segments[2]),
        sessionId: decodeURIComponent(segments[3]),
      };
    }

    // Legacy: #/project/{projectId}/session/{sessionId} (backwards compat)
    if (segments[0] === 'project' && segments[1] && segments[2] === 'session' && segments[3]) {
      return {
        view: 'session',
        source: null,
        projectId: decodeURIComponent(segments[1]),
        sessionId: decodeURIComponent(segments[3]),
      };
    }

    // Unknown route -> welcome
    return { view: 'welcome', source: null, projectId: null, sessionId: null };
  }

  /**
   * Handle a route change by delegating to the appropriate App method.
   */
  async function handleRoute(route) {
    const App = window.App;
    if (!App) return;

    App._routerDriven = true;
    try {
      if (route.view === 'welcome') {
        App.showView('welcome');
      } else if (route.view === 'session' && route.projectId && route.sessionId) {
        // Find session in loaded list, or construct minimal object for deep-link
        let session = null;
        if (App.state && App.state.allSessions) {
          session = App.state.allSessions.find(function (s) {
            return s.sessionId === route.sessionId &&
              s.projectId === route.projectId &&
              (!route.source || s.source === route.source);
          });
        }
        if (!session) {
          session = {
            sessionId: route.sessionId,
            projectId: route.projectId,
            source: route.source || 'claude',
            title: route.sessionId.slice(0, 8),
          };
        }
        await App.openSession(session);
      } else if (route.view === 'stats') {
        if (window.Stats && window.Stats.show) {
          window.Stats.show(route.projectId || undefined);
        } else {
          App.showView('stats');
        }
      } else if (route.view === 'timeline') {
        if (window.Timeline && window.Timeline.show) {
          window.Timeline.show();
        } else {
          App.showView('timeline');
        }
      } else if (route.view === 'prompts') {
        if (window.Prompts && window.Prompts.activate) {
          window.Prompts.activate(route.projectId || '', route.sessionId || '');
        } else {
          App.showView('prompts');
        }
      } else {
        App.showView('welcome');
      }
    } finally {
      App._routerDriven = false;
    }
  }

  /**
   * hashchange event handler. Skipped when _navigating flag is set.
   */
  function onHashChange() {
    if (_navigating) {
      _navigating = false;
      return;
    }
    const route = parseHash(window.location.hash);
    handleRoute(route);
  }

  /**
   * Initialize the router: attach the hashchange listener and navigate
   * to the current hash if one is already present.
   */
  function init() {
    window.addEventListener('hashchange', onHashChange);

    // If the page loaded with a hash, navigate to it
    if (window.location.hash && window.location.hash !== '#' && window.location.hash !== '#/') {
      const route = parseHash(window.location.hash);
      handleRoute(route);
    }
  }

  /**
   * Programmatically navigate to a route. Sets the hash but prevents the
   * hashchange handler from double-triggering by using the _navigating flag.
   * @param {string} route - e.g. "#/session/claude/projId/sessId"
   */
  function navigate(route) {
    if (window.location.hash === route) return;
    _navigating = true;
    window.location.hash = route;
  }

  /**
   * Return the current parsed route.
   */
  function getCurrentRoute() {
    return parseHash(window.location.hash);
  }

  return {
    init,
    navigate,
    getCurrentRoute,
  };
})();
