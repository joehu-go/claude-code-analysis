'use strict';

var DiagramRenderer = {
    C: {
        cyan: '#00f5ff',
        purple: '#a855f7',
        pink: '#ec4899',
        blue: '#3b82f6',
        green: '#22c55e',
        text: '#e2e8f0',
        muted: '#94a3b8',
        bg: 'rgba(18,18,26,0.95)'
    },

    d1: function() {
        var svg = document.getElementById('d1');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<text x="325" y="25" text-anchor="middle" fill="' + C.purple + '" font-size="14" font-weight="600" font-family="Orbitron">上下文隔离策略</text>' +
            '<rect x="30" y="45" width="270" height="130" rx="8" fill="' + C.bg + '" stroke="' + C.cyan + '" stroke-width="1.5"/>' +
            '<text x="165" y="68" text-anchor="middle" fill="' + C.cyan + '" font-size="13" font-weight="600">Fork (轻量级)</text>' +
            '<text x="50" y="92" fill="' + C.muted + '" font-size="11">继承父完整上下文</text>' +
            '<text x="50" y="110" fill="' + C.muted + '" font-size="11">字节级API前缀一致</text>' +
            '<text x="50" y="128" fill="' + C.muted + '" font-size="11">后台任务并行化</text>' +
            '<text x="50" y="146" fill="' + C.muted + '" font-size="11">无 SendMessage 支持</text>' +
            '<rect x="350" y="45" width="270" height="130" rx="8" fill="' + C.bg + '" stroke="' + C.pink + '" stroke-width="1.5"/>' +
            '<text x="485" y="68" text-anchor="middle" fill="' + C.pink + '" font-size="13" font-weight="600">Teammate (重量级)</text>' +
            '<text x="370" y="92" fill="' + C.muted + '" font-size="11">独立进程/独立上下文</text>' +
            '<text x="370" y="110" fill="' + C.muted + '" font-size="11">通过mailbox/team文件通信</text>' +
            '<text x="370" y="128" fill="' + C.muted + '" font-size="11">真正独立的"助手"</text>' +
            '<text x="370" y="146" fill="' + C.muted + '" font-size="11">支持 SendMessage 持续对话</text>';
    },

    d2: function() {
        var svg = document.getElementById('d2');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var steps = [
            { t: '路由判断', d: 'fork / subagent_type / team' },
            { t: '参数准备', d: 'forkParentSystemPrompt' },
            { t: '执行分发', d: 'Async / Sync' },
            { t: '状态转换', d: 'running → completed/failed/killed' }
        ];
        var html = '';
        for (var i = 0; i < steps.length; i++) {
            var y = 20 + i * 45;
            html += '<circle cx="25" cy="' + (y + 18) + '" r="12" fill="' + C.cyan + '" opacity="0.2" stroke="' + C.cyan + '" stroke-width="1.5"/>';
            html += '<text x="25" y="' + (y + 22) + '" text-anchor="middle" fill="' + C.cyan + '" font-size="11" font-weight="700" font-family="Orbitron">' + (i + 1) + '</text>';
            html += '<rect x="45" y="' + y + '" width="480" height="36" rx="6" fill="' + C.bg + '" stroke="' + C.cyan + '" stroke-width="1"/>';
            html += '<text x="60" y="' + (y + 15) + '" fill="' + C.text + '" font-size="12" font-weight="600" font-family="Rajdhani">' + steps[i].t + '</text>';
            html += '<text x="60" y="' + (y + 29) + '" fill="' + C.muted + '" font-size="10" font-family="Rajdhani">' + steps[i].d + '</text>';
        }
        svg.innerHTML = html;
    },

    d3: function() {
        var svg = document.getElementById('d3');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var steps = ['GetCommands(cwd) 聚合所有来源', 'GetSkillDirCommands 扫描目录', '解析 SKILL.md frontmatter', 'CreateSkillCommand 创建对象'];
        var html = '';
        for (var i = 0; i < steps.length; i++) {
            var y = 20 + i * 40;
            html += '<circle cx="25" cy="' + (y + 15) + '" r="10" fill="' + C.purple + '"/>';
            html += '<text x="25" y="' + (y + 19) + '" text-anchor="middle" fill="#fff" font-size="10" font-weight="700" font-family="Orbitron">' + (i + 1) + '</text>';
            html += '<rect x="45" y="' + y + '" width="440" height="30" rx="5" fill="rgba(168,85,247,0.1)" stroke="' + C.purple + '" stroke-width="1"/>';
            html += '<text x="55" y="' + (y + 20) + '" fill="' + C.text + '" font-size="11" font-family="Rajdhani">' + steps[i] + '</text>';
        }
        svg.innerHTML = html;
    },

    d4: function() {
        var svg = document.getElementById('d4');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var steps = [
            { t: 'ValidateInput', d: 'FindCommand / CheckPermissions', c: C.cyan },
            { t: 'Context === "fork"', d: 'ExecuteForkedSkill → 子Agent', c: C.pink },
            { t: 'Context === "inline"', d: 'ProcessPromptSlashCommand', c: C.purple },
            { t: 'ToolResult', d: '{ Data, NewMessages }', c: C.blue }
        ];
        var html = '';
        for (var i = 0; i < steps.length; i++) {
            var y = 15 + i * 42;
            html += '<rect x="25" y="' + y + '" width="500" height="35" rx="6" fill="' + C.bg + '" stroke="' + steps[i].c + '" stroke-width="1.5"/>';
            html += '<text x="40" y="' + (y + 14) + '" fill="' + steps[i].c + '" font-size="11" font-weight="600" font-family="Rajdhani">' + steps[i].t + '</text>';
            html += '<text x="40" y="' + (y + 28) + '" fill="' + C.muted + '" font-size="10" font-family="Rajdhani">' + steps[i].d + '</text>';
        }
        svg.innerHTML = html;
    },

    d5: function() {
        var svg = document.getElementById('d5');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var layers = [
            { n: '1', t: '发现层', d: 'Skill 名称 + 简短描述', c: C.cyan, y: 20 },
            { n: '2', t: '上下文层', d: 'SKILL.md 完整内容', c: C.purple, y: 65 },
            { n: '3', t: '动态层', d: '${CLAUDE_SKILL_DIR}/config.json', c: C.pink, y: 110 }
        ];
        var html = '<line x1="45" y1="45" x2="45" y2="130" stroke="' + C.muted + '" stroke-width="2" opacity="0.3"/>';
        for (var i = 0; i < layers.length; i++) {
            var l = layers[i];
            html += '<circle cx="45" cy="' + (l.y + 20) + '" r="16" fill="' + l.c + '" opacity="0.15" stroke="' + l.c + '" stroke-width="1.5"/>';
            html += '<text x="45" y="' + (l.y + 25) + '" text-anchor="middle" fill="' + l.c + '" font-size="12" font-weight="700" font-family="Orbitron">' + l.n + '</text>';
            html += '<rect x="70" y="' + l.y + '" width="410" height="40" rx="6" fill="' + C.bg + '" stroke="' + l.c + '" stroke-width="1"/>';
            html += '<text x="85" y="' + (l.y + 15) + '" fill="' + l.c + '" font-size="11" font-weight="600" font-family="Rajdhani">Layer ' + l.n + ': ' + l.t + '</text>';
            html += '<text x="85" y="' + (l.y + 30) + '" fill="' + C.muted + '" font-size="10" font-family="Rajdhani">' + l.d + '</text>';
        }
        svg.innerHTML = html;
    },

    d6: function() {
        var svg = document.getElementById('d6');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<rect x="20" y="25" width="230" height="100" rx="8" fill="rgba(0,245,255,0.08)" stroke="' + C.cyan + '" stroke-width="1.5"/>' +
            '<text x="30" y="50" fill="' + C.cyan + '" font-size="11" font-weight="600">API Round 1 (ID: a1)</text>' +
            '<text x="40" y="75" fill="' + C.muted + '" font-size="10">[用户消息]</text>' +
            '<text x="40" y="90" fill="' + C.muted + '" font-size="10">[Assistant消息]</text>' +
            '<text x="40" y="105" fill="' + C.muted + '" font-size="10">[Tool_Use / Result]</text>' +
            '<line x1="260" y1="75" x2="290" y2="75" stroke="' + C.purple + '" stroke-width="2" stroke-dasharray="4,4" opacity="0.6"/>' +
            '<rect x="300" y="25" width="230" height="100" rx="8" fill="rgba(168,85,247,0.08)" stroke="' + C.purple + '" stroke-width="1.5"/>' +
            '<text x="310" y="50" fill="' + C.purple + '" font-size="11" font-weight="600">API Round 2 (ID: a2)</text>' +
            '<text x="320" y="75" fill="' + C.muted + '" font-size="10">[用户消息]</text>' +
            '<text x="320" y="90" fill="' + C.muted + '" font-size="10">[Assistant消息]</text>' +
            '<text x="320" y="105" fill="' + C.muted + '" font-size="10">[Tool_Use / Result]</text>';
    },

    d7: function() {
        var svg = document.getElementById('d7');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<defs><linearGradient id="tg" x1="0%" y1="0%" x2="100%" y2="0%">' +
            '<stop offset="0%" stop-color="' + C.cyan + '" stop-opacity="0.2"/>' +
            '<stop offset="83%" stop-color="' + C.purple + '" stop-opacity="0.4"/>' +
            '<stop offset="93%" stop-color="' + C.pink + '" stop-opacity="0.6"/>' +
            '<stop offset="100%" stop-color="#ef4444" stop-opacity="0.8"/></linearGradient></defs>' +
            '<rect x="30" y="35" width="540" height="35" rx="17" fill="rgba(0,0,0,0.3)" stroke="' + C.muted + '" stroke-width="1" opacity="0.5"/>' +
            '<rect x="30" y="35" width="540" height="35" rx="17" fill="url(#tg)"/>' +
            '<text x="30" y="25" fill="' + C.muted + '" font-size="9" font-family="Orbitron">0%</text>' +
            '<text x="150" y="25" fill="' + C.purple + '" font-size="9" font-family="Orbitron">WARNING</text>' +
            '<text x="180" y="25" fill="' + C.muted + '" font-size="8">83%</text>' +
            '<text x="470" y="25" fill="' + C.pink + '" font-size="9" font-family="Orbitron">AUTOCOMPACT</text>' +
            '<text x="520" y="25" fill="' + C.muted + '" font-size="8">93%</text>' +
            '<text x="570" y="25" fill="#ef4444" font-size="9" font-family="Orbitron">ERROR</text>';
    },

    d8: function() {
        var svg = document.getElementById('d8');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var stages = [
            { t: 'Snip Compact', d: '删除旧 round', c: C.cyan },
            { t: 'Microcompact', d: '清理旧工具结果', c: C.blue },
            { t: 'Context Collapse', d: '折叠消息到摘要', c: C.purple },
            { t: 'Autocompact', d: '调用模型生成摘要', c: C.pink },
            { t: 'API 调用', d: '发送请求', c: C.cyan },
            { t: 'Reactive Compact', d: '兜底：413错误后恢复', c: C.pink }
        ];
        var html = '';
        for (var i = 0; i < stages.length; i++) {
            var y = 15 + i * 34;
            html += '<circle cx="25" cy="' + (y + 14) + '" r="10" fill="' + stages[i].c + '" opacity="0.2" stroke="' + stages[i].c + '" stroke-width="1.5"/>';
            html += '<text x="25" y="' + (y + 18) + '" text-anchor="middle" fill="' + stages[i].c + '" font-size="10" font-weight="700" font-family="Orbitron">' + (i + 1) + '</text>';
            html += '<rect x="42" y="' + y + '" width="485" height="28" rx="5" fill="' + C.bg + '" stroke="' + stages[i].c + '" stroke-width="1" opacity="0.8"/>';
            html += '<text x="55" y="' + (y + 12) + '" fill="' + stages[i].c + '" font-size="10" font-weight="600" font-family="Rajdhani">' + stages[i].t + '</text>';
            html += '<text x="55" y="' + (y + 23) + '" fill="' + C.muted + '" font-size="9" font-family="Rajdhani">' + stages[i].d + '</text>';
        }
        svg.innerHTML = html;
    },

    d9: function() {
        var svg = document.getElementById('d9');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<rect x="200" y="15" width="150" height="45" rx="8" fill="' + C.bg + '" stroke="' + C.cyan + '" stroke-width="2"/>' +
            '<text x="275" y="35" text-anchor="middle" fill="' + C.cyan + '" font-size="12" font-weight="600" font-family="Rajdhani">API 调用</text>' +
            '<text x="275" y="50" text-anchor="middle" fill="' + C.muted + '" font-size="9">成功 / 失败(413)</text>' +
            '<line x1="275" y1="60" x2="275" y2="170" stroke="' + C.cyan + '" stroke-width="2" opacity="0.5"/>' +
            '<polygon points="275,170 270,162 280,162" fill="' + C.cyan + '" opacity="0.7"/>' +
            '<rect x="200" y="170" width="150" height="25" rx="6" fill="rgba(0,245,255,0.15)" stroke="' + C.cyan + '" stroke-width="1"/>' +
            '<text x="275" y="187" text-anchor="middle" fill="' + C.cyan + '" font-size="10">继续正常流程</text>' +
            '<path d="M 200 38 L 80 38 L 80 90" stroke="' + C.pink + '" stroke-width="2" fill="none" opacity="0.5"/>' +
            '<text x="140" y="33" fill="' + C.pink + '" font-size="9">失败 (413)</text>' +
            '<rect x="15" y="90" width="130" height="70" rx="6" fill="rgba(168,85,247,0.1)" stroke="' + C.purple + '" stroke-width="1.5"/>' +
            '<text x="80" y="112" text-anchor="middle" fill="' + C.purple + '" font-size="10" font-weight="600">Context Collapse</text>' +
            '<text x="80" y="130" text-anchor="middle" fill="' + C.muted + '" font-size="9">排空 / 重试API</text>' +
            '<path d="M 350 38 L 420 38 L 420 90" stroke="' + C.pink + '" stroke-width="2" fill="none" opacity="0.5"/>' +
            '<rect x="405" y="90" width="130" height="70" rx="6" fill="rgba(236,72,153,0.1)" stroke="' + C.pink + '" stroke-width="1.5"/>' +
            '<text x="470" y="112" text-anchor="middle" fill="' + C.pink + '" font-size="10" font-weight="600">Reactive Compact</text>' +
            '<text x="470" y="130" text-anchor="middle" fill="' + C.muted + '" font-size="9">媒体恢复 / 重试</text>';
    },

    d10: function() {
        var svg = document.getElementById('d10');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var nodes = [
            { t: '会话开始', d: '注入 skill_listing', x: 30, y: 20 },
            { t: '用户请求', d: '/commit', x: 260, y: 20 },
            { t: 'SkillTool.Call()', d: '加载 SKILL.md', x: 30, y: 110 },
            { t: '模型读取', d: '理解任务指令', x: 260, y: 110 }
        ];
        var html = '';
        for (var i = 0; i < nodes.length; i++) {
            var c = i % 2 === 0 ? C.cyan : C.purple;
            var n = nodes[i];
            html += '<rect x="' + n.x + '" y="' + n.y + '" width="200" height="55" rx="8" fill="' + C.bg + '" stroke="' + c + '" stroke-width="1.5"/>';
            html += '<text x="' + (n.x + 100) + '" y="' + (n.y + 22) + '" text-anchor="middle" fill="' + c + '" font-size="12" font-weight="600">' + n.t + '</text>';
            html += '<text x="' + (n.x + 100) + '" y="' + (n.y + 42) + '" text-anchor="middle" fill="' + C.muted + '" font-size="10">' + n.d + '</text>';
        }
        html += '<line x1="230" y1="48" x2="260" y2="48" stroke="' + C.cyan + '" stroke-width="1.5" opacity="0.5"/>';
        html += '<line x1="125" y1="75" x2="125" y2="110" stroke="' + C.purple + '" stroke-width="1.5" opacity="0.5"/>';
        html += '<line x1="290" y1="48" x2="290" y2="110" stroke="' + C.purple + '" stroke-width="1.5" opacity="0.5"/>';
        svg.innerHTML = html;
    },

    d11: function() {
        var svg = document.getElementById('d11');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var steps = [
            { t: '1a. 工具级 DENY?', c: C.pink },
            { t: '1b. 工具级 ASK?', c: C.purple },
            { t: '1c. 子命令检查', c: C.blue },
            { t: '1d-1g. 安全检查', c: C.pink },
            { t: '2a. bypass模式?', c: C.green },
            { t: '2b. ALLOW规则?', c: C.green },
            { t: '3. 默认 → ASK', c: C.cyan }
        ];
        var html = '';
        for (var i = 0; i < steps.length; i++) {
            var y = 15 + i * 38;
            html += '<rect x="30" y="' + y + '" width="520" height="30" rx="6" fill="' + C.bg + '" stroke="' + steps[i].c + '" stroke-width="1.5"/>';
            html += '<text x="45" y="' + (y + 20) + '" fill="' + steps[i].c + '" font-size="11" font-weight="600" font-family="Rajdhani">' + steps[i].t + '</text>';
            if (i < steps.length - 1) {
                html += '<line x1="285" y1="' + (y + 32) + '" x2="285" y2="' + (y + 35) + '" stroke="' + C.muted + '" stroke-width="1.5" opacity="0.4"/>';
            }
        }
        svg.innerHTML = html;
    },

    d12: function() {
        var svg = document.getElementById('d12');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var items = [
            { t: '规则优先级', d: 'Deny > Ask > Allow', c: C.pink },
            { t: '安全检查', d: '.git/.claude/.vscode', c: C.pink },
            { t: '拒绝追踪', d: '3次连续/20次累计', c: C.purple },
            { t: '远程killswitch', d: 'Statsig feature gate', c: C.blue },
            { t: '路径归一化', d: 'filepath.Clean + symlink', c: C.cyan },
            { t: 'NTFS绕过检测', d: 'ADS/8.3/UNC/DOS', c: C.cyan }
        ];
        var html = '';
        for (var i = 0; i < items.length; i++) {
            var y = 15 + i * 30;
            html += '<rect x="20" y="' + y + '" width="8" height="22" rx="2" fill="' + items[i].c + '"/>';
            html += '<text x="40" y="' + (y + 12) + '" fill="' + items[i].c + '" font-size="10" font-weight="600">' + items[i].t + '</text>';
            html += '<text x="180" y="' + (y + 12) + '" fill="' + C.muted + '" font-size="10">' + items[i].d + '</text>';
        }
        svg.innerHTML = html;
    },

    d13: function() {
        var svg = document.getElementById('d13');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<text x="300" y="25" text-anchor="middle" fill="' + C.purple + '" font-size="12" font-weight="600" font-family="Orbitron">System Prompt 结构</text>' +
            '<rect x="20" y="40" width="560" height="60" rx="8" fill="rgba(0,245,255,0.05)" stroke="' + C.cyan + '" stroke-width="1.5"/>' +
            '<text x="40" y="60" fill="' + C.cyan + '" font-size="10" font-weight="600">静态部分 (cacheScope="global")</text>' +
            '<text x="40" y="80" fill="' + C.muted + '" font-size="9">角色定义 + 基础规则 + 安全边界</text>' +
            '<line x1="300" y1="100" x2="300" y2="115" stroke="' + C.purple + '" stroke-width="2" stroke-dasharray="4,4"/>' +
            '<text x="300" y="112" text-anchor="middle" fill="' + C.purple + '" font-size="8">SYSTEM_PROMPT_DYNAMIC_BOUNDARY</text>' +
            '<line x1="300" y1="115" x2="300" y2="130" stroke="' + C.purple + '" stroke-width="2" stroke-dasharray="4,4"/>' +
            '<rect x="20" y="130" width="560" height="40" rx="8" fill="rgba(168,85,247,0.05)" stroke="' + C.purple + '" stroke-width="1.5"/>' +
            '<text x="40" y="150" fill="' + C.purple + '" font-size="10" font-weight="600">动态部分 (cacheScope="org" / null)</text>' +
            '<text x="40" y="165" fill="' + C.muted + '" font-size="9">session_guidance + memory + mcp_instructions</text>';
    },

    d14: function() {
        var svg = document.getElementById('d14');
        if (!svg || svg.children.length) return;
        var C = this.C;
        svg.innerHTML = '<text x="275" y="20" text-anchor="middle" fill="' + C.purple + '" font-size="11" font-weight="600" font-family="Orbitron">Layer 1: API 级别分割</text>' +
            '<rect x="30" y="35" width="150" height="70" rx="6" fill="rgba(0,245,255,0.1)" stroke="' + C.cyan + '" stroke-width="1"/>' +
            '<text x="105" y="55" text-anchor="middle" fill="' + C.cyan + '" font-size="10" font-weight="600">global</text>' +
            '<text x="105" y="75" text-anchor="middle" fill="' + C.muted + '" font-size="8">静态部分</text>' +
            '<rect x="200" y="35" width="150" height="70" rx="6" fill="rgba(168,85,247,0.1)" stroke="' + C.purple + '" stroke-width="1"/>' +
            '<text x="275" y="55" text-anchor="middle" fill="' + C.purple + '" font-size="10" font-weight="600">org</text>' +
            '<text x="275" y="75" text-anchor="middle" fill="' + C.muted + '" font-size="8">会话缓存</text>' +
            '<rect x="370" y="35" width="150" height="70" rx="6" fill="rgba(236,72,153,0.1)" stroke="' + C.pink + '" stroke-width="1"/>' +
            '<text x="445" y="55" text-anchor="middle" fill="' + C.pink + '" font-size="10" font-weight="600">null</text>' +
            '<text x="445" y="75" text-anchor="middle" fill="' + C.muted + '" font-size="8">动态/MCP</text>' +
            '<text x="275" y="130" text-anchor="middle" fill="' + C.purple + '" font-size="11" font-weight="600" font-family="Orbitron">Layer 2: Section 级 Memoization</text>' +
            '<rect x="100" y="145" width="350" height="50" rx="6" fill="' + C.bg + '" stroke="' + C.muted + '" stroke-width="1"/>' +
            '<text x="275" y="165" text-anchor="middle" fill="' + C.text + '" font-size="10">全局 SectionCache Map</text>' +
            '<text x="275" y="183" text-anchor="middle" fill="' + C.muted + '" font-size="9">name → computed value</text>';
    },

    d15: function() {
        var svg = document.getElementById('d15');
        if (!svg || svg.children.length) return;
        var C = this.C;
        var steps = [
            { t: 'resolveSection()', d: '检查缓存 / 计算新值' },
            { t: '写入 globalCache', d: 'items[name] = value' },
            { t: 'ClearSystemPromptSections()', d: '/clear 或 /compact 时调用' }
        ];
        var html = '';
        for (var i = 0; i < steps.length; i++) {
            var y = 20 + i * 50;
            html += '<circle cx="30" cy="' + (y + 20) + '" r="14" fill="' + C.purple + '" opacity="0.2" stroke="' + C.purple + '" stroke-width="1.5"/>';
            html += '<text x="30" y="' + (y + 25) + '" text-anchor="middle" fill="' + C.purple + '" font-size="10" font-weight="700" font-family="Orbitron">' + (i + 1) + '</text>';
            html += '<rect x="55" y="' + y + '" width="420" height="40" rx="6" fill="' + C.bg + '" stroke="' + C.purple + '" stroke-width="1"/>';
            html += '<text x="70" y="' + (y + 16) + '" fill="' + C.text + '" font-size="11" font-weight="600">' + steps[i].t + '</text>';
            html += '<text x="70" y="' + (y + 32) + '" fill="' + C.muted + '" font-size="9">' + steps[i].d + '</text>';
        }
        svg.innerHTML = html;
    },

    markRendered: function(svg) {
        if (svg) svg.classList.add('rendered');
    }
};
