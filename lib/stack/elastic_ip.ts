import { CfnOutput, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import { CfnEIP } from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";

export interface ElasticIpStackProps extends StackProps {
    /** The stage of this stack (dev, prod). */
    stage: string,
}

export class ElasticIpStack extends Stack {
    /** The allocation ID of the bot's address, which the bot stack attaches to its instance. */
    public readonly allocationId: string;

    constructor(scope: Construct, id: string, props: ElasticIpStackProps) {
        super(scope, id, props);

        const eip = new CfnEIP(this, `MM-Bot-ElasticIP-${props.stage}`);
        // bmm.skiff.dev points at this address, so it must outlive the stack: a new one
        // means changing DNS and waiting for every plugin to pick it up.
        eip.applyRemovalPolicy(RemovalPolicy.RETAIN);
        this.allocationId = eip.attrAllocationId;
        new CfnOutput(this, 'MM-Bot-ElasticIP-Output', {
            value: eip.attrPublicIp
        });
        new CfnOutput(this, 'MM-Bot-ElasticIP-AllocationId-Output', {
            value: eip.attrAllocationId
        });
    }
}