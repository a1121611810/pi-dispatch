// 思考档位回执的类型。叶子模块。

/**
 * 思考档位回执：父方要的档位与实际发给孩子的档位。
 * `modelKnown: false` = 模型不在目录里 ⇒ 未校验、原样透传。
 */
export interface ThinkingReceipt {
  /** 父方要的档位 */
  requested?: string;
  /** 实际发给孩子的档位（不发后缀 = undefined ⇒ 沿用会话默认） */
  effective?: string;
  /** 生效档位与请求档位不同（降级或 pi 口径的收档） */
  adjusted: boolean;
  /** 模型认出来了没有（false = 未校验） */
  modelKnown: boolean;
  /** 一句话说明：为什么是这个档 */
  reason?: string;
}
