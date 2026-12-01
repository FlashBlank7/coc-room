// Orthographic folding is for the search index only. Never use the result for
// source quotes or UTF-16 offsets. This deliberately small, auditable table is
// not a translation dictionary (ambiguous characters use the common form).
const variantPairs = `
書书 櫃柜 檢检 屍尸 體体 間间 門门 開开 關关 離离 帶带 過过 處处 來来 這这 夢梦
復复 甦苏 結结 語语 獎奖 勵励 還还 覺觉 現现 觀观 對对 話话 說说 與与 當当 時时
會会 讓让 請请 後后 頭头 裡里 線线 員员 張张 燒烧 毀毁 牆墙 鑰钥 鎖锁 藥药 記记
帳账 擋挡 聽听 聲声 見见 內内 從从 為为 個个 們们 無无 沒没 發发 傷伤 損损 懼惧
觸触 壞坏 戰战 鬥斗 槍枪 劍剑 櫥橱 傳传 靈灵 護护 調调 瘋疯 醫医 館馆 樓楼 層层
廳厅 鐘钟 錶表 鏡镜 壇坛 跡迹 響响 儀仪 偵侦 證证 據据 險险 難难 點点 擲掷 顆颗
懲惩 罰罚 隱隐 資资 訊讯 檔档 機机 構构 廢废 棄弃 舊旧 經经 歷历 憶忆 獲获 試试
驗验 認认 識识 質质 問问 題题 應应 該该 將将 進进 遠远 運运 動动 達达 選选 擇择
尋寻 獵猎 獸兽 龍龙 鳥鸟 魚鱼 馬马 貓猫 貝贝 蟲虫 絲丝 紅红 綠绿 藍蓝 黃黄 複复
褲裤 裝装 飾饰 鐵铁 鋼钢 銅铜 銀银 錢钱 鑽钻 鉤钩 鈴铃 針针 釘钉 錯错 鋒锋 鋸锯
鋪铺 鍋锅 鍊链 鏈链 錘锤 鑑鉴 鋤锄 鐮镰 鐲镯 銳锐 錄录 鍾钟 鍵键 鎮镇 鏽锈 鑿凿
燈灯 電电 網网 腦脑 計计 數数 號号 碼码 頁页 節节 圖图 畫画 寫写 讀读 簽签 筆笔
紙纸 紀纪 錦锦 縮缩 繩绳 繪绘 繫系 聯联 職职 聖圣 聰聪 肅肃 脅胁 膽胆 腸肠 腎肾
臟脏 腳脚 腫肿 脹胀 膠胶 臉脸 膚肤 臥卧 臨临 舉举 興兴 艦舰 艙舱 藝艺 萬万 葉叶
著着 葷荤 蒼苍 蓋盖 蓮莲 蔭荫 蔥葱 蔣蒋 蕩荡 薩萨 虛虚 虧亏 蝦虾 螞蚂 螢萤 蝸蜗
蠟蜡 蠻蛮 術术 衛卫 衝冲 補补 規规 視视 覽览 訂订 討讨 訓训 託托 訪访 設设 許许
訴诉 診诊 詞词 詠咏 詢询 詳详 誠诚 誤误 誦诵 課课 誰谁 談谈 論论 諜谍 諧谐 諾诺
謀谋 謎谜 謊谎 講讲 謝谢 謠谣 謹谨 譜谱 譯译 議议 負负 財财 貢贡 貧贫 貨货 販贩
貪贪 貫贯 責责 貴贵 買买 費费 貼贴 貿贸 賀贺 賄贿 賊贼 賓宾 賜赐 賞赏 賠赔 賢贤
賣卖 賬账 賭赌 賴赖 賺赚 購购 贈赠 贊赞 趕赶 趙赵 趨趋 踐践 踴踊 蹤踪 躍跃 軍军
軌轨 軒轩 軟软 軸轴 載载 輕轻 輛辆 輝辉 輪轮 輯辑 輸输 輻辐 轉转 轎轿 轟轰 辦办
辭辞 邊边 遼辽 邏逻 鬱郁 鄉乡 鄧邓 鄭郑 鄰邻 郵邮 鄒邹 釀酿 釋释 釣钓 閃闪 閉闭
閒闲 閣阁 閥阀 閱阅 闊阔 闖闯 隊队 陣阵 陽阳 陰阴 陳陈 陸陆 階阶 隨随 際际 隸隶
雙双 雜杂 雞鸡 雲云 霧雾 霽霁 靜静 頂顶 頃顷 項项 順顺 須须 頑顽 頓顿 領领 頗颇
頸颈 頻频 額额 顏颜 願愿 類类 顧顾 顫颤 風风 飛飞 飢饥 飯饭 飲饮 飼饲 飽饱 餅饼
餓饿 餘余 餿馊 駕驾 駛驶 駐驻 騎骑 騙骗 騷骚 驅驱 驚惊 骯肮 髒脏 髮发 鬚须 鬧闹
鬆松 魘魇 魯鲁 鮮鲜 鯨鲸 鴉鸦 鴨鸭 鴻鸿 鴿鸽 鵝鹅 鷹鹰 鷗鸥 鹽盐 麥麦 麵面 齒齿
齡龄 龜龟 龐庞 龔龚 傑杰 備备 傭佣 債债 傾倾 僅仅 僑侨 僕仆 僞伪 億亿 儉俭 償偿
優优 儲储 兩两 冊册 冪幂 凍冻 凱凯 刪删 則则 剛刚 剝剥 創创 劇剧 劃划 劉刘 劑剂
勁劲 勞劳 勢势 勳勋 區区 協协 卻却 厭厌 厲厉 厠厕 參参 叢丛 吳吴 呂吕 嗎吗 嘔呕
嘆叹 嘗尝 嘩哗 嘯啸 噴喷 噸吨 嚇吓 嚴严 囑嘱 圍围 園园 圓圆 團团 壓压 墳坟 墜坠
壯壮 壽寿 夾夹 奪夺 奮奋 妝妆 婦妇 媽妈 嬰婴 孫孙 學学 寧宁 實实 審审 寶宝 專专
導导 尷尴 屢屡 屬属 岡冈 島岛 崗岗 嶺岭 幣币 帥帅 師师 幫帮 幹干 廣广 廁厕 廂厢
廚厨 廟庙 廠厂 彈弹 彎弯 徑径 徹彻 恆恒 恥耻 惱恼 惡恶 慘惨 慣惯 態态 慶庆 憂忧
憐怜 憑凭 憤愤 憲宪 懇恳 懷怀 懸悬 戀恋 戲戏 戶户 拋抛 挾挟 掃扫 採采 掙挣 掛挂
揀拣 揚扬 換换 搶抢 攝摄 摺折 摻掺 撈捞 撐撑 撥拨 撫抚 撲扑 擁拥 擊击 擔担 擴扩
擺摆 擱搁 擾扰 攔拦 攜携 攤摊 攢攒 敗败 敘叙 敵敌 斃毙 斷断 晝昼 暈晕 暢畅 暫暂
曆历 曉晓 朧胧 東东 棟栋 條条 棗枣 棧栈 極极 業业 榮荣 樂乐 標标 樞枢 樣样 樹树
樸朴 橋桥 檯台 檳槟 檻槛 櫻樱 權权 歡欢 歲岁 殘残 殞殒 殮殓 殼壳 氣气 氫氢 氬氩
汙污 淨净 淚泪 淺浅 渦涡 湯汤 溝沟 滅灭 滌涤 滯滞 滲渗 滿满 漁渔 漢汉 漸渐 漲涨
潑泼 潔洁 潛潜 潤润 濃浓 濕湿 濟济 濤涛 濫滥 濱滨 濾滤 瀉泻 瀏浏 瀨濑 灣湾 災灾
爐炉 爭争 爺爷 犧牺 狀状 獄狱 獨独 獰狞 獻献 瑪玛 環环 璣玑 瓊琼 產产 畝亩 畢毕
疇畴 疊叠 瘂哑 瘓痪 瘡疮 癡痴 癢痒 癥症 癲癫 皺皱 盜盗 盞盏 盧卢 盡尽 監监 盤盘
睜睁 睞睐 瞞瞒 瞭了 矚瞩 礎础 礙碍 礦矿 祕秘 禍祸 禮礼 禱祷 禪禅 禦御 種种 稱称
稅税 穀谷 穩稳 窩窝 窪洼 窮穷 竄窜 竅窍 竇窦 競竞 筍笋 箋笺 箏筝 箇个 範范 築筑
篩筛 籃篮 籌筹 籠笼 籤签 糧粮 糾纠 約约 紋纹 納纳 紐纽 純纯 紗纱 級级 紛纷 紡纺
終终 組组 絆绊 絕绝 統统 給给 絨绒 綁绑 綜综 維维 綱纲 緊紧 緒绪 締缔 緣缘 編编
緩缓 緯纬 練练 縣县 縱纵 總总 績绩 織织 繞绕 繼继 纏缠 纖纤 羅罗 義义 習习 翹翘
聞闻 聳耸 聶聂 聾聋 脈脉 脫脱 膩腻 膿脓 臘腊 臍脐 臺台 艱艰 艷艳 芻刍 苧苎 茲兹
莊庄 莖茎 莢荚 華华 萇苌 萊莱 萵莴 蔔卜 薑姜 薔蔷 藉借 藹蔼 蘆芦 蘇苏 蘊蕴 蘋苹
蘭兰 蠅蝇 蠶蚕 蠱蛊 衆众 裊袅 襖袄 襲袭 親亲 評评 誇夸 誘诱 譴谴 讚赞 讖谶 貞贞
貸贷 賦赋 贖赎 蹺跷 軀躯 農农 違违 遲迟 遷迁 遺遗 醜丑 釁衅 釐厘 鈔钞 鈕钮 銘铭
鋁铝 鋰锂 錨锚 錫锡 錮锢 鍥锲 鍬锹 鎊镑 頰颊 飄飘 飆飙 饑饥 饒饶 駭骇 髖髋 鬢鬓
魎魉 鱗鳞 鳳凤 鶴鹤 麽么 黨党 黴霉 齊齐 齋斋 齣出
`;

const variants = new Map<string, string>(variantPairs.trim().split(/\s+/u).map(pair => {
  const [traditional, simplified] = Array.from(pair);
  return [traditional!, simplified!];
}));

export function foldSearchText(str: string): string {
  return Array.from(str.normalize("NFKC").toLowerCase(), letter => variants.get(letter) ?? letter).join("");
}

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const alphanumeric = /[\p{Letter}\p{Number}]/u;

/** Preserve occurrences for term frequency; iterate Unicode codepoints, not
 * UTF-16 units, so supplementary ideographs remain whole tokens. */
export function tokenize(str: string): string[] {
  const tokens: string[] = [];
  let previousCjk = "";
  let word = "";
  const flushWord = () => {
    if (word) tokens.push(word);
    word = "";
  };
  for (const letter of foldSearchText(str)) {
    if (cjk.test(letter)) {
      flushWord();
      tokens.push(letter);
      if (previousCjk) tokens.push(previousCjk + letter);
      previousCjk = letter;
    } else {
      previousCjk = "";
      if (alphanumeric.test(letter)) word += letter;
      else flushWord();
    }
  }
  flushWord();
  return tokens;
}
