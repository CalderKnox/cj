# src

`index.js` 聚合公共 API，`cli.js` 负责命令行。实现入口见 [分析](insights/README.md)、[变换与审计](restore/README.md)和[运行时](engine/README.md)。

`restore/model/` 保存契约与计数。`shared/` 保存跨模式的策略， `utils/` 封装 Babel、文件与作用域操作。各变换类别的 `index.js` 导出可独立使用的 Babel 插件。

从仓库根目录运行 `git ls-files src` 查看文件清单，查阅 [本体](../ontology/README.md)了解模块依赖、pass 与守卫。
