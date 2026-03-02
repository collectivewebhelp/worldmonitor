import { Panel } from './Panel';
import type { NewsItem, ClusteredEvent, RelatedAsset, RelatedAssetContext } from '@/types';
import { THREAT_PRIORITY } from '@/services/threat-classifier';
import { formatTime, getCSSColor } from '@/utils';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';
import { analysisWorker, enrichWithVelocityML, getClusterAssetContext, MAX_DISTANCE_KM, activityTracker, generateSummary, translateText } from '@/services';
import { getSourcePropagandaRisk, getSourceTier, getSourceType, SOURCE_REGION_MAP } from '@/config/feeds';
import { SITE_VARIANT } from '@/config';
import { t, getCurrentLanguage } from '@/services/i18n';

/** Refresh interval in milliseconds (60 seconds) */
const REFRESH_INTERVAL_MS = 60 * 1000;

/** Summary cache TTL in milliseconds (10 minutes) */
const SUMMARY_CACHE_TTL = 10 * 60 * 1000;

/** Region tabs for the unified feed */
type RegionKey = 'all' | 'us' | 'europe' | 'middleeast' | 'africa' | 'latam' | 'asia';

interface RegionTab {
  key: RegionKey;
  labelKey: string;
  feedKeys: string[];
}

const REGION_TABS: RegionTab[] = [
  { key: 'all', labelKey: 'panels.unifiedFeed.allRegions', feedKeys: [] },
  { key: 'us', labelKey: 'panels.us', feedKeys: ['us', 'gov'] },
  { key: 'europe', labelKey: 'panels.europe', feedKeys: ['europe'] },
  { key: 'middleeast', labelKey: 'panels.middleeast', feedKeys: ['middleeast'] },
  { key: 'africa', labelKey: 'panels.africa', feedKeys: ['africa'] },
  { key: 'latam', labelKey: 'panels.latam', feedKeys: ['latam'] },
  { key: 'asia', labelKey: 'panels.asia', feedKeys: ['asia'] },
];

export class UnifiedNewsFeedPanel extends Panel {
  private activeRegion: RegionKey = 'all';
  private allItems: Map<string, NewsItem[]> = new Map();
  private deduplicatedItems: NewsItem[] = [];
  private relatedAssetContext = new Map<string, RelatedAssetContext>();
  private onRelatedAssetClick?: (asset: RelatedAsset) => void;
  private onRelatedAssetsFocus?: (assets: RelatedAsset[], originLabel: string) => void;
  private onRelatedAssetsClear?: () => void;
  private isFirstRender = true;
  private renderRequestId = 0;
  private boundScrollHandler: (() => void) | null = null;
  private boundClickHandler: (() => void) | null = null;

  // Live indicator and refresh
  private lastUpdateTime: Date | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastUpdateEl: HTMLElement | null = null;
  private liveBadgeEl: HTMLElement | null = null;
  private hasRefreshError = false;

  // Panel summary feature
  private summaryBtn: HTMLButtonElement | null = null;
  private summaryContainer: HTMLElement | null = null;
  private currentHeadlines: string[] = [];
  private lastHeadlineSignature = '';
  private isSummarizing = false;

  // Tabs
  private tabsContainer: HTMLElement | null = null;

  constructor() {
    super({ id: 'unified-news-feed', title: t('panels.unifiedFeed.title'), showCount: true, trackActivity: true });
    this.createTabs();
    this.createLiveIndicator();
    this.createSummarizeButton();
    this.setupActivityTracking();
    this.startRefreshTimer();
  }

  private createTabs(): void {
    this.tabsContainer = document.createElement('div');
    this.tabsContainer.className = 'unified-feed-tabs';

    REGION_TABS.forEach(tab => {
      const btn = document.createElement('button');
      btn.className = `unified-feed-tab ${tab.key === this.activeRegion ? 'active' : ''}`;
      btn.textContent = t(tab.labelKey);
      btn.dataset.region = tab.key;
      btn.addEventListener('click', () => this.setActiveRegion(tab.key));
      this.tabsContainer!.appendChild(btn);
    });

    // Insert tabs after header, before content
    this.element.insertBefore(this.tabsContainer, this.content);
  }

  private createLiveIndicator(): void {
    const header = this.getElement().querySelector('.panel-header-left');
    if (header) {
      // Live badge
      this.liveBadgeEl = document.createElement('span');
      this.liveBadgeEl.className = 'unified-feed-live-badge';
      this.liveBadgeEl.textContent = 'LIVE';
      header.appendChild(this.liveBadgeEl);

      // Last update time
      this.lastUpdateEl = document.createElement('span');
      this.lastUpdateEl.className = 'unified-feed-last-update';
      this.lastUpdateEl.textContent = '';
      header.appendChild(this.lastUpdateEl);
    }
  }

  private createSummarizeButton(): void {
    // Create summary container (inserted between tabs and content)
    this.summaryContainer = document.createElement('div');
    this.summaryContainer.className = 'panel-summary';
    this.summaryContainer.style.display = 'none';
    this.element.insertBefore(this.summaryContainer, this.content);

    // Create summarize button
    this.summaryBtn = document.createElement('button');
    this.summaryBtn.className = 'panel-summarize-btn';
    this.summaryBtn.innerHTML = '✨';
    this.summaryBtn.title = t('components.newsPanel.summarize');
    this.summaryBtn.addEventListener('click', () => this.handleSummarize());

    // Insert before count element
    const countEl = this.header.querySelector('.panel-count');
    if (countEl) {
      this.header.insertBefore(this.summaryBtn, countEl);
    } else {
      this.header.appendChild(this.summaryBtn);
    }
  }

  private setupActivityTracking(): void {
    activityTracker.register(this.panelId);

    activityTracker.onChange(this.panelId, (newCount) => {
      this.setNewBadge(newCount, newCount > 0);
    });

    this.boundScrollHandler = () => {
      activityTracker.markAsSeen(this.panelId);
    };
    this.content.addEventListener('scroll', this.boundScrollHandler);

    this.boundClickHandler = () => {
      activityTracker.markAsSeen(this.panelId);
    };
    this.element.addEventListener('click', this.boundClickHandler);
  }

  private startRefreshTimer(): void {
    // Update the "Last updated" display every second
    this.refreshTimer = setInterval(() => {
      this.updateLastUpdateDisplay();
    }, 1000);
  }

  private updateLastUpdateDisplay(): void {
    if (!this.lastUpdateEl || !this.lastUpdateTime) return;

    const now = new Date();
    const diff = Math.floor((now.getTime() - this.lastUpdateTime.getTime()) / 1000);

    if (diff < 60) {
      this.lastUpdateEl.textContent = `Updated ${diff}s ago`;
    } else {
      const mins = Math.floor(diff / 60);
      this.lastUpdateEl.textContent = `Updated ${mins}m ago`;
    }

    // Update live badge state
    if (this.liveBadgeEl) {
      if (this.hasRefreshError) {
        this.liveBadgeEl.textContent = 'ERROR';
        this.liveBadgeEl.className = 'unified-feed-live-badge error';
      } else if (diff < 90) {
        this.liveBadgeEl.textContent = 'LIVE';
        this.liveBadgeEl.className = 'unified-feed-live-badge';
      } else {
        this.liveBadgeEl.textContent = 'STALE';
        this.liveBadgeEl.className = 'unified-feed-live-badge stale';
      }
    }
  }

  public setRelatedAssetHandlers(options: {
    onRelatedAssetClick?: (asset: RelatedAsset) => void;
    onRelatedAssetsFocus?: (assets: RelatedAsset[], originLabel: string) => void;
    onRelatedAssetsClear?: () => void;
  }): void {
    this.onRelatedAssetClick = options.onRelatedAssetClick;
    this.onRelatedAssetsFocus = options.onRelatedAssetsFocus;
    this.onRelatedAssetsClear = options.onRelatedAssetsClear;
  }

  private setActiveRegion(region: RegionKey): void {
    if (this.activeRegion === region) return;
    this.activeRegion = region;

    // Update tab styles
    this.tabsContainer?.querySelectorAll('.unified-feed-tab').forEach(tab => {
      const tabEl = tab as HTMLElement;
      tabEl.classList.toggle('active', tabEl.dataset.region === region);
    });

    // Re-render with filtered items
    this.renderFilteredNews();
  }

  /**
   * Receive news items for a specific category/region
   * This method is called by the data loader for each category
   */
  public setRegionNews(category: string, items: NewsItem[]): void {
    this.allItems.set(category, items);
    this.deduplicateAndMerge();
    this.renderFilteredNews();
    this.lastUpdateTime = new Date();
    this.hasRefreshError = false;
  }

  /**
   * Mark refresh as failed - keeps previous items but shows warning
   */
  public markRefreshFailed(): void {
    this.hasRefreshError = true;
    this.updateLastUpdateDisplay();
  }

  /**
   * Deduplicate items across all sources
   * Uses normalized title + source + minute bucket for deduplication
   */
  private deduplicateAndMerge(): void {
    const seen = new Map<string, NewsItem>();
    const allRegionItems: NewsItem[] = [];

    // Collect all items from all regions
    this.allItems.forEach((items) => {
      allRegionItems.push(...items);
    });

    // Deduplicate by normalized key
    for (const item of allRegionItems) {
      const key = this.getDeduplicationKey(item);
      const existing = seen.get(key);

      // Keep the newer item if duplicate found
      if (!existing || item.pubDate > existing.pubDate) {
        seen.set(key, item);
      }
    }

    // Sort by date, newest first
    this.deduplicatedItems = Array.from(seen.values()).sort(
      (a, b) => b.pubDate.getTime() - a.pubDate.getTime()
    );
  }

  private getDeduplicationKey(item: NewsItem): string {
    // Normalize title: lowercase, remove punctuation, collapse whitespace
    const normalizedTitle = item.title
      .toLowerCase()
      .replace(/[^\w\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Bucket by minute (ignore seconds)
    const minuteBucket = Math.floor(item.pubDate.getTime() / 60000);

    return `${normalizedTitle}|${minuteBucket}`;
  }

  private getFilteredItems(): NewsItem[] {
    if (this.activeRegion === 'all') {
      return this.deduplicatedItems;
    }

    // Get feed keys for the selected region
    const regionTab = REGION_TABS.find(r => r.key === this.activeRegion);
    if (!regionTab) return this.deduplicatedItems;

    // Get items only from the selected region's categories
    const regionItems: NewsItem[] = [];
    for (const feedKey of regionTab.feedKeys) {
      const items = this.allItems.get(feedKey);
      if (items) {
        regionItems.push(...items);
      }
    }

    // Deduplicate region-specific items
    const seen = new Map<string, NewsItem>();
    for (const item of regionItems) {
      const key = this.getDeduplicationKey(item);
      const existing = seen.get(key);
      if (!existing || item.pubDate > existing.pubDate) {
        seen.set(key, item);
      }
    }

    return Array.from(seen.values()).sort(
      (a, b) => b.pubDate.getTime() - a.pubDate.getTime()
    );
  }

  private renderFilteredNews(): void {
    const items = this.getFilteredItems();

    if (items.length === 0) {
      this.renderRequestId += 1;
      this.setDataBadge('unavailable');
      this.showError(t('common.noNewsAvailable'));
      return;
    }

    this.setDataBadge('live');
    this.renderFlat(items);

    // Attempt clustered rendering in background
    void this.renderClustersAsync(items);
  }

  private renderFlat(items: NewsItem[]): void {
    this.setCount(items.length);
    this.currentHeadlines = items
      .slice(0, 5)
      .map(item => item.title)
      .filter((title): title is string => typeof title === 'string' && title.trim().length > 0);

    this.updateHeadlineSignature();

    const html = items
      .slice(0, 100) // Limit to 100 items for performance
      .map(
        (item) => `
      <div class="item ${item.isAlert ? 'alert' : ''}" ${item.monitorColor ? `style="border-inline-start-color: ${escapeHtml(item.monitorColor)}"` : ''}>
        <div class="item-source">
          ${escapeHtml(item.source)}
          ${item.lang && item.lang !== getCurrentLanguage() ? `<span class="lang-badge">${item.lang.toUpperCase()}</span>` : ''}
          ${item.isAlert ? '<span class="alert-tag">ALERT</span>' : ''}
        </div>
        <a class="item-title" href="${sanitizeUrl(item.link)}" target="_blank" rel="noopener">${escapeHtml(item.title)}</a>
        <div class="item-time">
          ${formatTime(item.pubDate)}
          ${getCurrentLanguage() !== 'en' ? `<button class="item-translate-btn" title="Translate" data-text="${escapeHtml(item.title)}">文</button>` : ''}
        </div>
      </div>
    `
      )
      .join('');

    this.setContent(html);
  }

  private async renderClustersAsync(items: NewsItem[]): Promise<void> {
    const requestId = ++this.renderRequestId;

    try {
      const clusters = await analysisWorker.clusterNews(items);
      if (requestId !== this.renderRequestId) return;
      const enriched = await enrichWithVelocityML(clusters);
      this.renderClusters(enriched);
    } catch (error) {
      if (requestId !== this.renderRequestId) return;
      console.warn('[UnifiedNewsFeedPanel] Failed to cluster news, keeping flat list:', error);
    }
  }

  private renderClusters(clusters: ClusteredEvent[]): void {
    // Sort by threat priority, then by time within same level
    const sorted = [...clusters].sort((a, b) => {
      const pa = THREAT_PRIORITY[a.threat?.level ?? 'info'];
      const pb = THREAT_PRIORITY[b.threat?.level ?? 'info'];
      if (pb !== pa) return pb - pa;
      return b.lastUpdated.getTime() - a.lastUpdated.getTime();
    });

    const totalItems = sorted.reduce((sum, c) => sum + c.sourceCount, 0);
    this.setCount(totalItems);
    this.relatedAssetContext.clear();

    this.currentHeadlines = sorted.slice(0, 5).map(c => c.primaryTitle);
    this.updateHeadlineSignature();

    const clusterIds = sorted.map(c => c.id);
    let newItemIds: Set<string>;

    if (this.isFirstRender) {
      activityTracker.updateItems(this.panelId, clusterIds);
      activityTracker.markAsSeen(this.panelId);
      newItemIds = new Set();
      this.isFirstRender = false;
    } else {
      const newIds = activityTracker.updateItems(this.panelId, clusterIds);
      newItemIds = new Set(newIds);
    }

    const html = sorted
      .slice(0, 100) // Limit for performance
      .map(cluster => {
        const isNew = newItemIds.has(cluster.id);
        const shouldHighlight = activityTracker.shouldHighlight(this.panelId, cluster.id);
        const showNewTag = activityTracker.isNewItem(this.panelId, cluster.id) && isNew;
        return this.renderClusterHtml(cluster, isNew, shouldHighlight, showNewTag);
      })
      .join('');

    this.setContent(html);
    this.bindRelatedAssetEvents();
  }

  private renderClusterHtml(
    cluster: ClusteredEvent,
    isNew: boolean,
    shouldHighlight: boolean,
    showNewTag: boolean
  ): string {
    const sourceBadge = cluster.sourceCount > 1
      ? `<span class="source-count">${t('components.newsPanel.sources', { count: String(cluster.sourceCount) })}</span>`
      : '';

    const velocity = cluster.velocity;
    const velocityBadge = velocity && velocity.level !== 'normal' && cluster.sourceCount > 1
      ? `<span class="velocity-badge ${velocity.level}">${velocity.trend === 'rising' ? '↑' : ''}+${velocity.sourcesPerHour}/hr</span>`
      : '';

    const newTag = showNewTag ? `<span class="new-tag">${t('common.new')}</span>` : '';
    const langBadge = cluster.lang && cluster.lang !== getCurrentLanguage()
      ? `<span class="lang-badge">${cluster.lang.toUpperCase()}</span>`
      : '';

    // Propaganda risk indicator
    const primaryPropRisk = getSourcePropagandaRisk(cluster.primarySource);
    const primaryPropBadge = primaryPropRisk.risk !== 'low'
      ? `<span class="propaganda-badge ${primaryPropRisk.risk}" title="${escapeHtml(primaryPropRisk.note || `State-affiliated: ${primaryPropRisk.stateAffiliated || 'Unknown'}`)}">${primaryPropRisk.risk === 'high' ? '⚠ State Media' : '! Caution'}</span>`
      : '';

    // Source credibility badge
    const primaryTier = getSourceTier(cluster.primarySource);
    const primaryType = getSourceType(cluster.primarySource);
    const tierLabel = primaryTier === 1 ? 'Wire' : '';
    const tierBadge = primaryTier <= 2
      ? `<span class="tier-badge tier-${primaryTier}" title="${primaryType === 'wire' ? 'Wire Service - Highest reliability' : primaryType === 'gov' ? 'Official Government Source' : 'Verified News Outlet'}">${primaryTier === 1 ? '★' : '●'}${tierLabel ? ` ${tierLabel}` : ''}</span>`
      : '';

    // Build "Also reported by" section
    const otherSources = cluster.topSources.filter(s => s.name !== cluster.primarySource);
    const topSourcesHtml = otherSources.length > 0
      ? `<span class="also-reported">Also:</span>` + otherSources
        .map(s => {
          const propRisk = getSourcePropagandaRisk(s.name);
          const propBadge = propRisk.risk !== 'low'
            ? `<span class="propaganda-badge ${propRisk.risk}" title="${escapeHtml(propRisk.note || `State-affiliated: ${propRisk.stateAffiliated || 'Unknown'}`)}">${propRisk.risk === 'high' ? '⚠' : '!'}</span>`
            : '';
          return `<span class="top-source tier-${s.tier}">${escapeHtml(s.name)}${propBadge}</span>`;
        })
        .join('')
      : '';

    const assetContext = getClusterAssetContext(cluster);
    if (assetContext && assetContext.assets.length > 0) {
      this.relatedAssetContext.set(cluster.id, assetContext);
    }

    const highlightClass = shouldHighlight ? 'highlight-new' : '';

    return `
      <div class="item clustered ${highlightClass} ${cluster.threat?.level || ''}" data-cluster-id="${escapeHtml(cluster.id)}">
        <div class="item-meta">
          <span class="item-source">
            ${tierBadge}${escapeHtml(cluster.primarySource)}${primaryPropBadge}${langBadge}
          </span>
          ${sourceBadge}${velocityBadge}${newTag}
        </div>
        <div class="cluster-top-sources">${topSourcesHtml}</div>
        <a class="item-title" href="${sanitizeUrl(cluster.primaryLink)}" target="_blank" rel="noopener">${escapeHtml(cluster.primaryTitle)}</a>
        <div class="item-time">${formatTime(cluster.lastUpdated)}</div>
      </div>
    `;
  }

  private bindRelatedAssetEvents(): void {
    this.content.querySelectorAll('.related-asset').forEach(el => {
      el.addEventListener('click', () => {
        const clusterId = el.closest('.related-assets')?.getAttribute('data-cluster-id');
        if (!clusterId) return;
        const context = this.relatedAssetContext.get(clusterId);
        if (!context) return;
        const assetName = el.getAttribute('data-asset-name');
        const asset = context.assets.find(a => a.name === assetName);
        if (asset) this.onRelatedAssetClick?.(asset);
      });

      el.addEventListener('mouseenter', () => {
        const clusterId = el.closest('.related-assets')?.getAttribute('data-cluster-id');
        if (!clusterId) return;
        const context = this.relatedAssetContext.get(clusterId);
        if (!context) return;
        this.onRelatedAssetsFocus?.(context.assets, context.origin.label);
      });

      el.addEventListener('mouseleave', () => {
        this.onRelatedAssetsClear?.();
      });
    });
  }

  // Summary functionality
  private async handleSummarize(): Promise<void> {
    if (this.isSummarizing || !this.summaryContainer || !this.summaryBtn) return;
    if (this.currentHeadlines.length === 0) return;

    const currentLang = getCurrentLanguage();
    const cacheKey = `panel_summary_v3_${SITE_VARIANT}_${this.panelId}_${this.activeRegion}_${currentLang}`;
    const cached = this.getCachedSummary(cacheKey);
    if (cached) {
      this.showSummary(cached);
      return;
    }

    this.isSummarizing = true;
    this.summaryBtn.innerHTML = '<span class="panel-summarize-spinner"></span>';
    this.summaryBtn.disabled = true;
    this.summaryContainer.style.display = 'block';
    this.summaryContainer.innerHTML = `<div class="panel-summary-loading">${t('components.newsPanel.generatingSummary')}</div>`;

    const sigAtStart = this.lastHeadlineSignature;

    try {
      const result = await generateSummary(this.currentHeadlines.slice(0, 8), undefined, this.panelId, currentLang);
      if (this.lastHeadlineSignature !== sigAtStart) {
        this.hideSummary();
        return;
      }
      if (result?.summary) {
        this.setCachedSummary(cacheKey, result.summary);
        this.showSummary(result.summary);
      } else {
        this.summaryContainer.innerHTML = '<div class="panel-summary-error">Could not generate summary</div>';
        setTimeout(() => this.hideSummary(), 3000);
      }
    } catch {
      this.summaryContainer.innerHTML = '<div class="panel-summary-error">Summary failed</div>';
      setTimeout(() => this.hideSummary(), 3000);
    } finally {
      this.isSummarizing = false;
      this.summaryBtn.innerHTML = '✨';
      this.summaryBtn.disabled = false;
    }
  }

  private showSummary(summary: string): void {
    if (!this.summaryContainer) return;
    this.summaryContainer.style.display = 'block';
    this.summaryContainer.innerHTML = `
      <div class="panel-summary-content">
        <span class="panel-summary-text">${escapeHtml(summary)}</span>
        <button class="panel-summary-close" title="${t('components.newsPanel.close')}">×</button>
      </div>
    `;
    this.summaryContainer.querySelector('.panel-summary-close')?.addEventListener('click', () => this.hideSummary());
  }

  private hideSummary(): void {
    if (!this.summaryContainer) return;
    this.summaryContainer.style.display = 'none';
    this.summaryContainer.innerHTML = '';
  }

  private getHeadlineSignature(): string {
    return JSON.stringify(this.currentHeadlines.slice(0, 5).sort());
  }

  private updateHeadlineSignature(): void {
    const newSig = this.getHeadlineSignature();
    if (newSig !== this.lastHeadlineSignature) {
      this.lastHeadlineSignature = newSig;
      if (this.summaryContainer?.style.display === 'block') {
        this.hideSummary();
      }
    }
  }

  private getCachedSummary(key: string): string | null {
    try {
      const cached = localStorage.getItem(key);
      if (!cached) return null;
      const parsed = JSON.parse(cached);
      if (!parsed.headlineSignature) { localStorage.removeItem(key); return null; }
      if (parsed.headlineSignature !== this.lastHeadlineSignature) return null;
      if (Date.now() - parsed.timestamp > SUMMARY_CACHE_TTL) { localStorage.removeItem(key); return null; }
      return parsed.summary;
    } catch {
      return null;
    }
  }

  private setCachedSummary(key: string, summary: string): void {
    try {
      localStorage.setItem(key, JSON.stringify({
        headlineSignature: this.lastHeadlineSignature,
        summary,
        timestamp: Date.now(),
      }));
    } catch { /* storage full */ }
  }

  public destroy(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.boundScrollHandler) {
      this.content.removeEventListener('scroll', this.boundScrollHandler);
    }
    if (this.boundClickHandler) {
      this.element.removeEventListener('click', this.boundClickHandler);
    }
    super.destroy();
  }
}
