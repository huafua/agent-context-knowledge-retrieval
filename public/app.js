let cachedSources = [];
let pendingDeleteId = null;
let currentRunningId = null;

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
}

function formatDate(isoStr) {
    if (!isoStr) return '-';
    try {
        const d = new Date(isoStr);
        if (isNaN(d.getTime())) return isoStr;
        const pad = (n) => String(n).padStart(2, '0');
        const year = d.getFullYear();
        const month = pad(d.getMonth() + 1);
        const day = pad(d.getDate());
        const hours = pad(d.getHours());
        const mins = pad(d.getMinutes());
        const secs = pad(d.getSeconds());
        return `${year}-${month}-${day} ${hours}:${mins}:${secs}`;
    } catch {
        return isoStr;
    }
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `<span>${type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️'}</span> <span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(10px)';
        toast.style.transition = 'all 0.2s';
        setTimeout(() => toast.remove(), 200);
    }, 3200);
}

// Modal management
function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
        modal.classList.add('active');
        document.body.style.overflow = 'hidden';
    }
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
        modal.classList.remove('active');
        document.body.style.overflow = '';
    }
}

function handleBackdropClick(event, modalId) {
    if (event.target.id === modalId) {
        closeModal(modalId);
    }
}

// Close modals on Escape key
window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach(modal => {
            modal.classList.remove('active');
        });
        document.body.style.overflow = '';
    }
});

// Load sources and global call statistics
async function loadSources() {
    const tbody = document.getElementById('sources-table-body');
    const emptyState = document.getElementById('empty-state');
    const statCount = document.getElementById('stat-total-sources');
    const statTotalCalls = document.getElementById('stat-total-calls');
    if (!tbody) return;

    try {
        const [sourcesRes, logsRes] = await Promise.all([
            fetch('/api/sources'),
            fetch('/api/logs').catch(() => null)
        ]);

        const sources = await sourcesRes.json();
        cachedSources = Array.isArray(sources) ? sources : [];

        if (statCount) {
            statCount.textContent = cachedSources.length;
        }

        if (logsRes && statTotalCalls) {
            try {
                const logsData = await logsRes.json();
                statTotalCalls.textContent = `${logsData.totalCalls || 0} 次`;
            } catch {}
        }

        renderSourcesTable(cachedSources);
    } catch (err) {
        console.error('Failed to load sources:', err);
        showToast('無法連接註冊中心 API', 'error');
    }
}

// Open modal showing call logs exclusively for the selected source
async function openSourceLogsModal(sourceId) {
    const source = cachedSources.find(s => s.id === sourceId) || { id: sourceId, name: '未命名來源', callCount: 0 };
    document.getElementById('source-logs-modal-name').textContent = source.name || '未命名來源';
    document.getElementById('source-logs-modal-id').textContent = source.id;
    document.getElementById('source-logs-modal-count').textContent = `${source.callCount || 0} 次`;

    const tbody = document.getElementById('source-logs-modal-tbody');
    const emptyState = document.getElementById('source-logs-modal-empty');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--slate-400); padding: 24px;">載入日誌中...</td></tr>';
    if (emptyState) emptyState.style.display = 'none';

    openModal('source-logs-modal');

    try {
        const response = await fetch('/api/logs');
        const data = await response.json();
        const allLogs = data.recentLogs || [];
        const sourceLogs = allLogs.filter(l => l.sourceId === sourceId);

        // Update count dynamically
        document.getElementById('source-logs-modal-count').textContent = `${sourceLogs.length} 次`;

        if (sourceLogs.length === 0) {
            tbody.innerHTML = '';
            if (emptyState) emptyState.style.display = 'block';
            return;
        }

        if (emptyState) emptyState.style.display = 'none';
        tbody.innerHTML = sourceLogs.map(log => {
            const isSuccess = log.status === 'success';
            const statusClass = isSuccess ? 'status-chip success' : 'status-chip error';
            const statusText = isSuccess ? `成功 (${log.statusCode || 200})` : `失敗 (${log.statusCode || 500})`;
            const isDashboard = log.agent === 'Web Dashboard';
            const agentClass = isDashboard ? 'agent-chip dashboard' : 'agent-chip';

            return `
                <tr>
                    <td><span class="log-time">${escapeHtml(formatDate(log.timestamp))}</span></td>
                    <td>
                        <span class="${agentClass}" title="${escapeHtml(log.agent || '')}">
                            ${isDashboard ? '🖥' : '🤖'} ${escapeHtml(log.agent || 'Agent')}
                        </span>
                    </td>
                    <td>
                        <span class="${statusClass}" style="font-size: 11.5px; padding: 2px 8px;">
                            ${escapeHtml(statusText)}
                        </span>
                    </td>
                    <td style="text-align: right;">
                        <span class="log-duration">${escapeHtml(log.durationMs != null ? log.durationMs + 'ms' : '-')}</span>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--rose-600); padding: 20px;">載入日誌失敗：${escapeHtml(err.message)}</td></tr>`;
    }
}

// Trigger explicit refresh and health check
async function triggerRefresh() {
    const refreshIcon = document.getElementById('refresh-icon');
    if (refreshIcon) refreshIcon.style.animation = 'spin 0.8s linear infinite';

    try {
        const response = await fetch('/refresh');
        const data = await response.json();

        if (data.success) {
            cachedSources = data.sources || [];
            const statCount = document.getElementById('stat-total-sources');
            if (statCount) statCount.textContent = cachedSources.length;
            renderSourcesTable(cachedSources);

            if (data.totalCalls != null) {
                const statTotalCalls = document.getElementById('stat-total-calls');
                if (statTotalCalls) statTotalCalls.textContent = `${data.totalCalls} 次`;
            }

            if (data.prunedCount > 0) {
                showToast(`已重新整理：連線失敗並自動清除 ${data.prunedCount} 個失效來源`, 'info');
            } else {
                showToast('已重新整理：所有服務來源連線正常', 'success');
            }
        } else {
            await loadSources();
        }
    } catch (err) {
        await loadSources();
    } finally {
        if (refreshIcon) refreshIcon.style.animation = '';
    }
}

function renderSourcesTable(sources) {
    const tbody = document.getElementById('sources-table-body');
    const emptyState = document.getElementById('empty-state');
    if (!tbody) return;

    if (sources.length === 0) {
        tbody.innerHTML = '';
        if (emptyState) emptyState.style.display = 'block';
        return;
    }

    if (emptyState) emptyState.style.display = 'none';
    tbody.innerHTML = sources.map(source => {
        const initials = (source.name || 'SR').substring(0, 2).toUpperCase();
        const callCount = source.callCount || 0;
        const countBadgeClass = callCount > 0 ? 'badge-calls' : 'badge-calls zero';

        return `
            <tr>
                <td>
                    <div class="source-name-cell">
                        <div class="source-avatar">${escapeHtml(initials)}</div>
                        <div>
                            <div>${escapeHtml(source.name || '未命名來源')}</div>
                            <div class="source-id-sub">${escapeHtml(source.id)}</div>
                        </div>
                    </div>
                </td>
                <td style="color: var(--slate-600);">${escapeHtml(source.description || '-')}</td>
                <td>
                    <code class="url-code" title="${escapeHtml(source.callbackUrl)}">${escapeHtml(source.callbackUrl)}</code>
                </td>
                <td style="text-align: center;">
                    <button type="button" class="${countBadgeClass}" onclick="openSourceLogsModal('${escapeHtml(source.id)}')" title="點擊查看「${escapeHtml(source.name || '')}」的調用日誌">
                        <span>📊</span> ${escapeHtml(String(callCount))} 次
                    </button>
                </td>
                <td style="text-align: right;">
                    <div class="actions-cell" style="justify-content: flex-end;">
                        <button class="btn-run" onclick="runSource('${escapeHtml(source.id)}')">
                            <span>▶</span> 執行
                        </button>
                        <button class="btn-delete" onclick="promptDeleteSource('${escapeHtml(source.id)}', '${escapeHtml(source.name)}')">
                            <span>🗑</span> 刪除
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

// Search filter
function handleSearch() {
    const query = (document.getElementById('search-input')?.value || '').toLowerCase().trim();
    if (!query) {
        renderSourcesTable(cachedSources);
        return;
    }

    const filtered = cachedSources.filter(s =>
        (s.name && s.name.toLowerCase().includes(query)) ||
        (s.description && s.description.toLowerCase().includes(query)) ||
        (s.id && s.id.toLowerCase().includes(query)) ||
        (s.callbackUrl && s.callbackUrl.toLowerCase().includes(query))
    );
    renderSourcesTable(filtered);
}

// Run source with modal presentation
async function runSource(id) {
    currentRunningId = id;
    const source = cachedSources.find(s => s.id === id) || { name: '來源執行', id, callbackUrl: '-' };

    document.getElementById('run-modal-name').textContent = source.name;
    document.getElementById('run-modal-id').textContent = `ID: ${source.id}`;
    document.getElementById('run-modal-url').textContent = source.callbackUrl || '-';

    const statusBadge = document.getElementById('run-modal-status');
    const outputElem = document.getElementById('run-modal-output');
    const legacyOutput = document.getElementById('output');

    statusBadge.className = 'status-chip running';
    statusBadge.textContent = '連線執行中...';
    outputElem.textContent = '正在呼叫來源 callback URL，請稍候...';

    // Hook rerun button
    const rerunBtn = document.getElementById('run-modal-rerun-btn');
    if (rerunBtn) {
        rerunBtn.onclick = () => runSource(id);
    }

    openModal('run-modal');

    try {
        const startTime = Date.now();
        const response = await fetch('/run?source_id=' + encodeURIComponent(id));
        const duration = Date.now() - startTime;
        const data = await response.json();

        if (response.ok && data.success) {
            statusBadge.className = 'status-chip success';
            statusBadge.textContent = `成功 (HTTP ${response.status} • ${duration}ms)`;
        } else {
            statusBadge.className = 'status-chip error';
            statusBadge.textContent = `失敗 (HTTP ${response.status} • ${duration}ms)`;
        }

        const formatted = JSON.stringify(data, null, 2);
        outputElem.textContent = formatted;
        if (legacyOutput) legacyOutput.textContent = formatted;
    } catch (error) {
        statusBadge.className = 'status-chip error';
        statusBadge.textContent = '連線失敗';
        outputElem.textContent = error.message;
        if (legacyOutput) legacyOutput.textContent = error.message;
    } finally {
        // Refresh call counters
        await loadSources();
    }
}

function copyResultOutput() {
    const text = document.getElementById('run-modal-output')?.textContent;
    if (text) {
        navigator.clipboard.writeText(text).then(() => {
            showToast('已複製執行結果 JSON 到剪貼簿', 'success');
        }).catch(() => {
            showToast('複製失敗', 'error');
        });
    }
}

// Delete confirmation modal
function promptDeleteSource(id, name) {
    pendingDeleteId = id;
    document.getElementById('delete-modal-name').textContent = name || id;
    document.getElementById('delete-modal-id').textContent = id;

    const confirmBtn = document.getElementById('delete-modal-confirm-btn');
    confirmBtn.onclick = executeDeleteSource;
    confirmBtn.disabled = false;
    confirmBtn.textContent = '確認刪除';

    openModal('delete-modal');
}

// Legacy direct call compatibility
function deleteSource(id) {
    promptDeleteSource(id, id);
}

async function executeDeleteSource() {
    if (!pendingDeleteId) return;
    const confirmBtn = document.getElementById('delete-modal-confirm-btn');
    confirmBtn.disabled = true;
    confirmBtn.textContent = '刪除中...';

    try {
        const response = await fetch('/delete?id=' + encodeURIComponent(pendingDeleteId), { method: 'DELETE' });
        const result = await response.json();

        if (result.success) {
            closeModal('delete-modal');
            showToast('來源已成功自註冊中心移除', 'success');
            await loadSources();
        } else {
            showToast(result.error || '無法刪除來源', 'error');
            confirmBtn.disabled = false;
            confirmBtn.textContent = '確認刪除';
        }
    } catch (err) {
        showToast(err.message || '刪除發生異常', 'error');
        confirmBtn.disabled = false;
        confirmBtn.textContent = '確認刪除';
    } finally {
        pendingDeleteId = null;
    }
}

// Automatically load on startup
window.addEventListener('DOMContentLoaded', () => {
    loadSources();
});
