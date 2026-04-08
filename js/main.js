'use strict';

var TabLoader = {
    loadedTabs: {},

    loadTab: function(tabId, callback) {
        if (this.loadedTabs[tabId]) {
            callback();
            return;
        }
        var xhr = new XMLHttpRequest();
        xhr.open('GET', 'tabs/' + tabId + '.html?_=' + Date.now(), true);
        xhr.onreadystatechange = function() {
            if (xhr.readyState === 4 && xhr.status === 200) {
                var container = document.getElementById('content-container');
                container.insertAdjacentHTML('beforeend', xhr.responseText);
                TabLoader.loadedTabs[tabId] = true;
                callback();
            }
        };
        xhr.send();
    },

    init: function() {
        var tabs = document.querySelectorAll('.tab');
        for (var i = 0; i < tabs.length; i++) {
            tabs[i].addEventListener('click', function() {
                var targetId = this.getAttribute('data-tab');
                TabLoader.switchTab(targetId, this);
            });
        }

        // First tab is inline
        TabLoader.loadedTabs['multi-agent'] = true;

        // Init markdown source toggle
        MarkdownSourceViewer.init();

        // Keyboard navigation
        document.addEventListener('keydown', function(e) {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                var tabs = document.querySelectorAll('.tab');
                var idx = -1;
                for (var i = 0; i < tabs.length; i++) {
                    if (tabs[i].classList.contains('active')) {
                        idx = i;
                        break;
                    }
                }
                var next = e.key === 'ArrowLeft'
                    ? (idx > 0 ? idx - 1 : tabs.length - 1)
                    : (idx < tabs.length - 1 ? idx + 1 : 0);
                tabs[next].click();
            }
        });
    },

    switchTab: function(targetId, tabElement) {
        var tabs = document.querySelectorAll('.tab');
        for (var j = 0; j < tabs.length; j++) {
            tabs[j].classList.remove('active');
        }
        tabElement.classList.add('active');

        this.loadTab(targetId, function() {
            var panels = document.querySelectorAll('.content-panel');
            for (var k = 0; k < panels.length; k++) {
                panels[k].classList.remove('active');
            }
            var targetPanel = document.getElementById(targetId);
            if (targetPanel) {
                targetPanel.classList.add('active');
                // Load and render markdown source for this tab
                MarkdownSourceViewer.loadForTab(targetId);
            }
        });
    }
};

var MarkdownSourceViewer = {
    loadedMarkdown: {},
    tabMapping: {
        'multi-agent': 'docs/multi-agent-architecture.md',
        'skill': 'docs/skill-mechanism.md',
        'context': 'docs/context-compression-mechanism.md',
        'permission': 'docs/permissions-design.md',
        'prompt': 'docs/prompt_design_analysis.md'
    },

    init: function() {
        // Load markdown for first tab immediately
        MarkdownSourceViewer.loadForTab('multi-agent');
    },

    loadForTab: function(tabId) {
        var mdFile = this.tabMapping[tabId];
        if (!mdFile) return;

        if (this.loadedMarkdown[tabId]) {
            return; // Already loaded
        }

        console.log('Loading markdown for:', tabId, mdFile);
        var xhr = new XMLHttpRequest();
        xhr.open('GET', mdFile, true);
        xhr.onreadystatechange = function() {
            if (xhr.readyState === 4 && xhr.status === 200) {
                MarkdownSourceViewer.renderMarkdown(tabId, xhr.responseText);
                MarkdownSourceViewer.loadedMarkdown[tabId] = true;
            }
        };
        xhr.send();
    },

    renderMarkdown: function(tabId, markdown) {
        var panel = document.getElementById(tabId);
        if (!panel) return;

        // Parse markdown using marked.js
        var html = '';
        if (typeof marked !== 'undefined') {
            html = marked.parse(markdown);
        } else {
            // Fallback: simple pre formatting
            html = '<pre>' + markdown.replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</pre>';
        }

        // Set markdown content directly to panel
        panel.innerHTML = '<div class="markdown-source">' + html + '</div>';
    }
};

document.addEventListener('DOMContentLoaded', function() {
    TabLoader.init();
});
