// 整合包实例 ID 的格式约束。launch-target 用它校验解析目标，modpack-manager 用它
// 校验新建实例；只有一份定义，避免两处正则漂移。
const INSTANCE_ID_PATTERN = /^[0-9A-Za-z._-]{1,100}$/;

module.exports = { INSTANCE_ID_PATTERN };
