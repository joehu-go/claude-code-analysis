'use strict';

var TabLoader = {
    loadedTabs: {},

    loadTab: function(tabId, callback) {
        if (this.loadedTabs[tabId]) {
            callback();
            return;
        }
        var xhr = new XMLHttpRequest();
        xhr.open('GET', 'tabs/' + tabId + '.html', true);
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

        // First tab is inline, just init diagrams
        TabLoader.loadedTabs['multi-agent'] = true;
        TabLoader.initDiagrams();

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
                TabLoader.observeDiagramsInPanel(targetPanel);
            }
        });
    },

    observer: null,

    initDiagrams: function() {
        var self = this;
        this.observer = new IntersectionObserver(function(entries) {
            entries.forEach(function(entry) {
                if (entry.isIntersecting) {
                    var svg = entry.target;
                    var id = svg.id;
                    if (DiagramRenderer[id]) {
                        DiagramRenderer[id]();
                        DiagramRenderer.markRendered(svg);
                        self.observer.unobserve(svg);
                    }
                }
            });
        }, { rootMargin: '100px' });

        this.observeDiagramsInPanel(document.getElementById('multi-agent'));
    },

    observeDiagramsInPanel: function(panel) {
        if (!panel) return;
        var svgs = panel.querySelectorAll('.diagram-svg');
        for (var i = 0; i < svgs.length; i++) {
            this.observer.observe(svgs[i]);
        }
    }
};

document.addEventListener('DOMContentLoaded', function() {
    TabLoader.init();
});
