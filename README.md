# label-edgeone
EdgeOne Pages 版标签扫码录入：多人账号、数据隔离、管理员管理全部。
- 前端 index.html：直播扫码（BarcodeDetector 优先、ZXing 兜底），多帧同一数据 >=3 次确认有效后按字段分类填入（物料10位补01、69码、日期、托盘、箱号、序列号）。
- 后端 edge-functions/api/[[default]].js：注册/登录（HttpOnly Cookie）、记录 CRUD、管理员账号管理；第一个注册账号自动 admin；普通用户只能操作自己数据。
- 存储：EdgeOne KV 全局变量 label_kv（控制台开通 KV、建命名空间、绑定项目变量名 label_kv）。
部署：edgeone makers deploy -n label-edgeone -t <API Token>
