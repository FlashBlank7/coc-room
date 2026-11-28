const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const phase = process.argv[2] || 'official';
const origin = 'http://127.0.0.1:19803';
const relay = 'http://127.0.0.1:8787';
const observations = [], errors = [];
const environment = {
    node: process.version, executable: fs.realpathSync(process.execPath), temp: fs.realpathSync(require('node:os').tmpdir()), repo: fs.realpathSync(path.join(__dirname, '../..'))
};
assert.ok(environment.temp.startsWith('F:') && environment.repo.startsWith('F:'));
const by = (p, name) => p.getByRole('button', {
    name, exact: true
});
const pause = p => p.waitForTimeout(180);
async function history(p) {
    return p.locator('div.overflow-y-auto').filter({
        has: p.locator('#live-story')
    }).first();
}
async function metrics(p) {
    return (await history(p)).evaluate(el => {
        const row = [...el.querySelectorAll('[id^="table-event-"]')].find(x => x.getBoundingClientRect().bottom > el.getBoundingClientRect().top);
        return {
            top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight, first: row?.textContent.slice(0, 100), firstId: row?.id, firstOffset: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null, windowY: window.scrollY
        };
    });
}
async function mid(p) {
    await (await history(p)).evaluate(el => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * .45;
        el.dispatchEvent(new Event('scroll', {
            bubbles: true
        }));
    });
    await pause(p);
}
async function observe(p, label, action) {
    await mid(p);
    const before = await metrics(p);
    await action();
    await pause(p);
    const after = await metrics(p);
    observations.push({
        label, before, after, delta: after.top - before.top
    });
    console.log(label, JSON.stringify({
        before: before.top, after: after.top, delta: after.top - before.top
    }));
    return {
        before, after
    };
}
async function stable(p, label, action) {
    const { before, after } = await observe(p, label, action);
    assert.equal(after.firstId, before.firstId, label + ' must preserve visible message');
    assert.ok(Math.abs(after.firstOffset - before.firstOffset) <= 2, label + ' must preserve visible message offset');
}
async function bottom(p) {
    await (await history(p)).evaluate(el => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event('scroll', {
            bubbles: true
        }));
    });
    await pause(p);
}
async function follows(p, label, action) {
    await bottom(p);
    await action();
    await pause(p);
    const state = await metrics(p);
    observations.push({
        label, ...state
    });
    assert.ok(state.height - state.client - state.top <= 2, label + ' follows latest message');
    assert.equal(await by(p, '回到最新消息').count(), 0, label + ' hides latest button at bottom');
}
async function composerActions(p, device) {
    assert.equal(await p.getByLabel('聊天附加检定', {
        exact: true
    }).count(), 0, device + ' default composer omits check controls');
    await stable(p, device + '-action-menu-escape', async () => {
        await by(p, '发言操作').click();
        const menu = p.getByLabel('发言操作选项', {
            exact: true
        });
        await menu.waitFor();
        const rect = await menu.boundingBox(), vp = p.viewportSize();
        assert.ok(rect.x >= 0 && rect.x + rect.width <= vp.width && rect.y >= 0 && rect.y + rect.height <= vp.height, device + ' action menu fits viewport');
        await p.screenshot({
            path: path.join(__dirname, 'final-' + device + '-action-menu.png')
        });
        await p.keyboard.press('Escape');
        assert.equal(await by(p, '发言操作').evaluate(el => el === document.activeElement), true);
    });
    await stable(p, device + '-attach-check', async () => {
        await by(p, '发言操作').click();
        await by(p, '附加检定').click();
        await p.getByLabel('附加检定项目', {
            exact: true
        }).waitFor();
    });
    await stable(p, device + '-choose-check-without-navigation', async () => {
        await p.getByLabel('附加检定项目', {
            exact: true
        }).fill('侦查');
        await p.getByLabel('附加检定难度', {
            exact: true
        }).selectOption('hard');
        assert.equal(await p.getByLabel('现场聊天记录', {
            exact: true
        }).count(), 1);
    });
    await stable(p, device + '-cancel-check', async () => by(p, '取消附加检定').click());
    await stable(p, device + '-book-open-close', async () => {
        await by(p, '贤者之书').click();
        await p.keyboard.press('Escape');
        assert.equal(await by(p, '贤者之书').evaluate(el => el === document.activeElement), true);
    });
}
async function currentAction(p, device) {
    await stable(p, device + '-current-action-task', async () => {
        await by(p, '打开调查员工具').click();
        await p.getByRole('dialog', {
            name: '我的工具', exact: true
        }).getByRole('button', {
            name: /^当前行动/
        }).click();
        const d = p.getByRole('dialog', {
            name: '当前行动', exact: true
        });
        await d.waitFor();
        const box = await d.boundingBox(), vp = p.viewportSize();
        assert.ok(box.x >= 0 && box.x + box.width <= vp.width && box.y >= 0 && box.y + box.height <= vp.height);
        await p.screenshot({
            path: path.join(__dirname, 'final-' + device + '-current-action.png')
        });
        await p.keyboard.press('Escape');
    });
}
async function compactRequest(p, device) {
    const row = p.locator('[id^="table-event-"]').filter({
        hasText: '我仔细检查信封上的封蜡。'
    }).first();
    const summary = row.locator('summary').filter({
        hasText: '处理检定'
    });
    await summary.waitFor();
    assert.equal(await row.getByRole('button', {
        name: '批准检定', exact: true
    }).isVisible(), false, device + ' approval is collapsed');
    await row.evaluate(el => el.scrollIntoView({
        block: 'center'
    }));
    await pause(p);
    const before = await metrics(p);
    await summary.click();
    await row.getByRole('button', {
        name: '批准检定', exact: true
    }).waitFor();
    await pause(p);
    const after = await metrics(p);
    assert.equal(after.firstId, before.firstId);
    assert.ok(Math.abs(after.firstOffset - before.firstOffset) <= 2);
    await summary.click();
    await pause(p);
    assert.equal(await row.getByRole('button', {
        name: '批准检定', exact: true
    }).isVisible(), false);
    const closed = await metrics(p);
    assert.equal(closed.firstId, before.firstId);
    assert.ok(Math.abs(closed.firstOffset - before.firstOffset) <= 2);
    observations.push({
        label: device + '-compact-check-expand-close', before, after, closed
    });
    await p.screenshot({
        path: path.join(__dirname, 'final-' + device + '-check-collapsed.png')
    });
}
async function role(p, name, label) {
    await p.locator('#room-own-table-seat').click();
    await by(p.getByRole('dialog', {
        name, exact: true
    }), label).click();
    await p.keyboard.press('Escape');
    await pause(p);
}
async function main() {
    const browser = await chromium.launch({
        channel: 'msedge', headless: true
    });
    let owner, friend;
    try {
        async function client(name) {
            const ctx = await browser.newContext({
                viewport: {
                    width: 1450, height: 1040
                }
            });
            const p = await ctx.newPage();
            p.setDefaultTimeout(15000);
            p.on('pageerror', e => errors.push({
                name, message: e.message
            }));
            await p.routeWebSocket(origin.replace(/^http/, 'ws') + '/**', () => {
            });
            await p.route('**/v1/rooms', async (r) => {
                const result = await r.fetch({
                    url: relay + '/v1/rooms'
                });
                await r.fulfill({
                    response: result
                });
            });
            await p.goto(origin);
            return p;
        }
        owner = await client('小林');
        await owner.getByRole('button', {
            name: /创建房间/
        }).click();
        await owner.getByLabel('你的称呼').fill('小林');
        await owner.getByLabel('房间名').fill('雨夜旧书店');
        await by(owner, '创建房间并进入').click();
        await owner.locator('#room-own-table-seat').waitFor();
        await role(owner, '小林', '我来当 KP');
        await owner.getByLabel('房间菜单', {
            exact: true
        }).click();
        await by(owner, '邀请朋友').click();
        const d = owner.getByRole('dialog', {
            name: '邀请朋友', exact: true
        });
        await d.getByLabel('要邀请的朋友称呼').fill('阿遥');
        await by(d, '生成专属邀请').click();
        await d.getByLabel('朋友邀请内容').waitFor();
        const invite = await d.getByLabel('朋友邀请内容').textContent();
        await owner.keyboard.press('Escape');
        friend = await client('阿遥');
        await friend.getByRole('button', {
            name: /加入房间/
        }).click();
        await friend.getByLabel('你的称呼').fill('阿遥');
        await friend.getByLabel('房间邀请', {
            exact: true
        }).fill(invite);
        await by(friend, '加入调查').click();
        await friend.locator('#room-own-table-seat').waitFor();
        await role(friend, '阿遥', '我来当调查员');
        if (phase === 'official') {
            await friend.locator('#room-own-table-seat').click();
            await by(friend, '详细车卡').click();
            await friend.getByLabel('姓名', {
                exact: true
            }).fill('陆宁');
            await friend.getByLabel('职业', {
                exact: true
            }).fill('记者');
            await by(friend, '加入常见调查技能').click();
            await by(friend, '保存到座位并回到现场').click();
            await friend.locator('#room-own-table-seat').waitFor();
            await by(owner, '打开 KP 导演台').click();
            await owner.getByLabel('当前情境名称', {
                exact: true
            }).fill('旧书店的雨夜');
            await owner.getByLabel('当前情境公开描述', {
                exact: true
            }).fill('雨水顺着橱窗淌下，柜台上压着一个尚未拆封的信封。');
            await by(owner, '把开场公开给所有玩家').click();
            await owner.keyboard.press('Escape');
        }
        async function say(p, text) {
            await p.getByLabel('现场发言', {
                exact: true
            }).fill(text);
            await by(p, '发送消息').click();
            await p.getByText(text, {
                exact: true
            }).first().waitFor();
        }
        const conversation = ['雨声盖住了街角的脚步声。', '我先看看书店的橱窗。', '玻璃上贴着一张褪色的营业时间表。', '门还开着吗？', '门缝里透出暖黄的灯光。', '我轻轻敲门，等一会儿。', '柜台后传来翻书声。', '有人在吗？我们想打听一件事。', '一位老人抬起头，示意你们进来。', '我收起雨伞，站到门边。', '木地板留着几道湿脚印。', '我看看脚印通向哪里。', '脚印在楼梯口停住了。', '楼上刚才有人经过吗？', '老人合上账本，没有立刻回答。', '我耐心等他开口。', '他指了指柜台上的信封。', '这个信封是留给我们的吗？', '信封上只写着昨天的日期。', '我先看看封口有没有被拆过。', '封蜡完好，旁边压着一枚旧书签。', '我把书签翻过来看看。', '背面画着一座小小的钟楼。', '我记下图案，再问问老人。', '老人说，钟楼已经停了很久。', '我想知道是谁把信送来的。', '他看向门口，声音放轻了。', '我回头确认街上还有没有人。', '街灯下面只剩下一把黑伞。', '我示意同伴先别出声。', '黑伞很快消失在雨里。', '我们先把信封收好。'];
        for (let i = 0; i < conversation.length; i++) {
            await say(i % 2 ? friend : owner, conversation[i]);
            if (phase === 'official' && i === 15) {
                await by(owner, '打开 KP 导演台').click();
                await owner.locator('summary').filter({
                    hasText: '线索与剧情裁定'
                }).click();
                await owner.getByText('事件与结局', {
                    exact: true
                }).click();
                await owner.getByLabel('桌上发生的事件', {
                    exact: true
                }).fill('楼上传来一声关门响。');
                await by(owner, '记录事件').click();
                await owner.keyboard.press('Escape');
            }
        }
        if (phase === 'official') {
            await by(friend, '发言操作').click();
            await by(friend, '附加检定').click();
            await friend.getByLabel('附加检定项目', {
                exact: true
            }).fill('侦查');
            await friend.getByLabel('现场发言', {
                exact: true
            }).fill('我仔细检查信封上的封蜡。');
            await by(friend, '发送消息').click();
            await owner.getByText('我仔细检查信封上的封蜡。', {
                exact: true
            }).first().waitFor();
            const tail = ['信封摸起来有些潮。', '先别急着拆开。', '我找一块干布垫在下面。', '老人把台灯挪近了一点。', '这样能看清封蜡的花纹。', '像是一枝折断的花。', '我把图案画在本子上。', '我们再看看信封背面。'];
            for (let i = 0; i < tail.length; i++)
                await say(i % 2 ? friend : owner, tail[i]);
            await compactRequest(owner, 'desktop');
            await owner.setViewportSize({
                width: 390, height: 844
            });
            await compactRequest(owner, 'mobile');
            await owner.setViewportSize({
                width: 1450, height: 1040
            });
            await currentAction(friend, 'desktop');
            await stable(owner, 'desktop-direct-check-dialog', async () => {
                await by(owner, '打开 KP 导演台').click();
                await by(owner.getByRole('dialog', {
                    name: '导演台', exact: true
                }), 'KP 直接发起检定').click();
                await owner.getByRole('dialog', {
                    name: 'KP 直接发起检定', exact: true
                }).waitFor();
                await owner.getByLabel('直接检定技能', {
                    exact: true
                }).fill('聆听');
                await owner.keyboard.press('Escape');
            });
            await stable(owner, 'desktop-select-existing-check', async () => {
                await by(owner, '发言操作').click();
                await by(owner, '查看检定请求').click();
                await owner.getByLabel('检定队列', {
                    exact: true
                }).getByText('侦查', {
                    exact: false
                }).first().waitFor();
                await by(owner, '关闭检定请求列表').click();
            });
            const incidentRow = owner.locator('[id^="table-event-"]').filter({
                hasText: '楼上传来一声关门响。'
            }).first();
            await incidentRow.evaluate(el => el.scrollIntoView({
                block: 'center'
            }));
            await pause(owner);
            const before = await metrics(owner);
            await incidentRow.getByLabel('消息操作', {
                exact: true
            }).click();
            await incidentRow.getByRole('button', {
                name: '裁定后果', exact: true
            }).click();
            await owner.getByRole('dialog', {
                name: '导演台', exact: true
            }).waitFor();
            await pause(owner);
            const during = await metrics(owner);
            assert.equal(during.firstId, before.firstId);
            assert.ok(Math.abs(during.firstOffset - before.firstOffset) <= 2);
            const selectedCause = await owner.getByLabel('触发剧情的事件', {
                exact: true
            }).inputValue();
            assert.ok(selectedCause && selectedCause === await incidentRow.getAttribute('id').then(id => id.replace('table-event-', '')));
            await owner.keyboard.press('Escape');
            observations.push({
                label: 'message-consequence-context-without-chat-jump', before, after: await metrics(owner)
            });
            await mid(owner);
            const beforeJump = await metrics(owner);
            await owner.getByRole('button', {
                name: /^展开骰子/
            }).click();
            await owner.getByLabel('待批准检定列表', {
                exact: true
            }).getByRole('button', {
                name: '跳到原消息', exact: true
            }).click();
            await pause(owner);
            const afterJump = await metrics(owner);
            assert.ok(Math.abs(afterJump.top - beforeJump.top) > 20);
            const target = owner.locator('[id^="table-event-"]').filter({
                hasText: '我仔细检查信封上的封蜡。'
            }).first();
            const targetBounds = await target.boundingBox(), historyBounds = await (await history(owner)).boundingBox();
            assert.ok(targetBounds.y >= historyBounds.y - 2 && targetBounds.y <= historyBounds.y + historyBounds.height);
            observations.push({
                label: 'explicit-jump-to-check', before: beforeJump, after: afterJump
            });
        }
        await owner.getByText(conversation.at(-1), {
            exact: true
        }).waitFor();
        await friend.getByText(conversation.at(-2), {
            exact: true
        }).waitFor();
        if (phase === 'baseline') {
            await observe(owner, 'typing', async () => {
                await owner.getByLabel('现场发言', {
                    exact: true
                }).fill('我再想想。');
            });
            await owner.getByLabel('现场发言', {
                exact: true
            }).fill('');
            await observe(owner, 'attach-check', async () => by(owner, '加号展开检定栏目').click());
            await observe(owner, 'select-check', async () => {
                await owner.getByLabel('附加检定项目', {
                    exact: true
                }).fill('侦查');
            });
            await by(owner, '取消附加检定').click();
            await observe(owner, 'open-director', async () => by(owner, '打开 KP 导演台').click());
            await owner.keyboard.press('Escape');
            await observe(owner, 'room-task-dialog', async () => {
                await owner.getByLabel('房间菜单', {
                    exact: true
                }).click();
                await by(owner, '本桌模组').click();
            });
            await owner.keyboard.press('Escape');
            await observe(owner, 'incoming-while-reading', async () => say(friend, '我找到了一张旧车票。'));
            await observe(owner, 'canvas-and-back', async () => {
                await by(owner, '画布').click();
                await pause(owner);
                await by(owner, '现场').click();
            });
            await owner.screenshot({
                path: path.join(__dirname, phase + '-desktop-reading.png')
            });
            await friend.setViewportSize({
                width: 390, height: 844
            });
            await mid(friend);
            await observe(friend, 'mobile-typing', async () => friend.getByLabel('现场发言', {
                exact: true
            }).fill('我等你的信号。'));
            await friend.getByLabel('现场发言', {
                exact: true
            }).fill('');
            await friend.screenshot({
                path: path.join(__dirname, phase + '-mobile-reading.png')
            });
        }
        else {
            assert.equal(await owner.getByLabel('现场聊天记录', {
                exact: true
            }).count(), 1);
            await composerActions(owner, 'desktop');
            await stable(owner, 'desktop-typing', async () => owner.getByLabel('现场发言', {
                exact: true
            }).fill('我再想想。'));
            await owner.getByLabel('现场发言', {
                exact: true
            }).fill('');
            await stable(owner, 'desktop-peer-incoming', async () => say(friend, '我找到了一张旧车票。'));
            await by(owner, '回到最新消息').waitFor();
            const beforeLatest = await metrics(owner);
            await by(owner, '回到最新消息').click();
            await pause(owner);
            const afterLatest = await metrics(owner);
            assert.ok(afterLatest.top > beforeLatest.top);
            assert.ok(afterLatest.height - afterLatest.top - afterLatest.client <= 2);
            assert.equal(await by(owner, '回到最新消息').count(), 0);
            observations.push({
                label: 'desktop-return-latest', before: beforeLatest, after: afterLatest
            });
            await follows(owner, 'desktop-peer-bottom-follow', async () => say(friend, '车票背面有一道铅笔印。'));
            await stable(owner, 'desktop-own-send-while-reading', async () => say(owner, '我把线索记在本上。'));
            await stable(owner, 'desktop-director-open-close', async () => {
                await by(owner, '打开 KP 导演台').click();
                await owner.keyboard.press('Escape');
            });
            await stable(owner, 'desktop-task-open-close', async () => {
                await owner.getByLabel('房间菜单', {
                    exact: true
                }).click();
                await by(owner, '本桌模组').click();
                await owner.keyboard.press('Escape');
            });
            await stable(owner, 'desktop-canvas-roundtrip-with-arrival', async () => {
                await by(owner, '画布').click();
                await say(friend, '我在门边等你。');
                await by(owner, '现场').click();
            });
            await stable(owner, 'desktop-record-roundtrip', async () => {
                await by(owner, '记录').click();
                await by(owner, '现场').click();
            });
            await follows(owner, 'desktop-own-bottom-follow', async () => say(owner, '好，我们一起上楼。'));
            await owner.screenshot({
                path: path.join(__dirname, 'final-desktop-populated.png')
            });
            const composer = owner.getByLabel('现场发言', {
                exact: true
            });
            const box = await composer.boundingBox();
            if (box)
                await owner.screenshot({
                    path: path.join(__dirname, 'final-desktop-composer.png'), clip: {
                        x: 225, y: Math.max(0, box.y - 70), width: 1225, height: 1040 - Math.max(0, box.y - 70)
                    }
                });
            await friend.setViewportSize({
                width: 390, height: 844
            });
            await pause(friend);
            if (phase === 'official')
                await currentAction(friend, 'mobile');
            await composerActions(friend, 'mobile');
            await stable(friend, 'mobile-typing', async () => friend.getByLabel('现场发言', {
                exact: true
            }).fill('我等你的信号。'));
            await friend.getByLabel('现场发言', {
                exact: true
            }).fill('');
            await stable(friend, 'mobile-incoming', async () => say(owner, '楼梯上传来一声轻响。'));
            await by(friend, '回到最新消息').click();
            await pause(friend);
            let mobile = await metrics(friend);
            assert.ok(mobile.height - mobile.client - mobile.top <= 2);
            await follows(friend, 'mobile-bottom-follow', async () => say(owner, '我们慢一点，别惊动楼上的人。'));
            await stable(friend, 'mobile-canvas-roundtrip', async () => {
                await by(friend, '画布').click();
                await by(friend, '现场').click();
            });
            await bottom(friend);
            assert.equal(await friend.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            const composerBox = await friend.getByLabel('现场发言', {
                exact: true
            }).boundingBox();
            assert.ok(composerBox && composerBox.y + composerBox.height <= 844);
            await friend.screenshot({
                path: path.join(__dirname, 'final-mobile-populated.png')
            });
        }
        assert.deepEqual(errors, []);
        fs.writeFileSync(path.join(__dirname, phase + '.json'), JSON.stringify({
            time: new Date().toISOString(), phase, origin, relay, environment, observations, errors, limits: ['Two isolated local browser contexts; no model calls or public deployment claim.', 'All room messages submitted through visible UI; no injected room events.']
        }, null, 2));
    }
    catch (e) {
        fs.writeFileSync(path.join(__dirname, phase + '-failed.json'), JSON.stringify({
            phase, error: String(e), environment, observations, errors
        }, null, 2));
        for (const [n, p] of [['owner', owner], ['friend', friend]])
            if (p) {
                await p.evaluate(() => {
                    for (const el of document.querySelectorAll('[aria-label="朋友邀请内容"]'))
                        el.textContent = '[invitation redacted]';
                    for (const el of document.querySelectorAll('input,textarea'))
                        if (/coc-room:/.test(el.value))
                            el.value = '[invitation redacted]';
                }).catch(() => {
                });
                await p.screenshot({
                    path: path.join(__dirname, phase + '-failure-' + n + '.png')
                }).catch(() => {
                });
                fs.writeFileSync(path.join(__dirname, phase + '-failure-' + n + '.txt'), (await p.locator('body').innerText().catch(() => '')).replace(/coc-room:v2:[\w-]+/g, '[invite]'));
            }
        throw e;
    }
    finally {
        await browser.close();
    }
}
main().catch(e => {
    console.error(String(e).replace(/coc-room:v2:[\w-]+/g, '[invite]'));
    process.exitCode = 1;
});
