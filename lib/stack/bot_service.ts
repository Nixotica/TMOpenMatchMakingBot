import { BlockDeviceVolume, EbsDeviceVolumeType } from "aws-cdk-lib/aws-autoscaling";
import { Table } from "aws-cdk-lib/aws-dynamodb";
import { CfnEIP, Instance, InstanceClass, InstanceSize, InstanceType, MachineImage, Peer, Port, RouterType, SecurityGroup, Subnet, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { BlockDevice } from "aws-cdk-lib/aws-autoscaling";
import { DockerImageAsset } from "aws-cdk-lib/aws-ecr-assets";
import { Repository } from "aws-cdk-lib/aws-ecr";
import { DockerImageName, ECRDeployment } from "cdk-ecr-deployment";
import { AwsLogDriver, Cluster, ContainerImage, DeploymentControllerType, Ec2Service, Ec2TaskDefinition, PlacementConstraint, Protocol } from "aws-cdk-lib/aws-ecs";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Code, Function as LambdaFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import { Rule } from "aws-cdk-lib/aws-events";
import { LambdaFunction as LambdaTarget } from "aws-cdk-lib/aws-events-targets";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import path = require("path");
import { Duration, Stack, StackProps } from "aws-cdk-lib";

export interface BotServiceStackProps extends StackProps {
    /** The stage of this stack (dev, prod). */
    stage: string,

    /** A bucket containing secrets used by the bot during runtime. */
    secretsBucket: Bucket,

    /** A table containing player specific information. */
    playerProfilesTable: Table,

    /** A table containing player elos by leaderboard. */
    playerElosTable: Table,

    /** A table containing match results. */
    matchResultsTable: Table,

    /** A table containing available matchmaking queues. */
    matchQueuesTable: Table,

    /** A table containing leaderboards. */
    leaderboardsTable: Table,

    /** A table containing ranks for the global leaderboard. */
    ranksTable: Table,

    /** A table containing ranks associated to leaderboards by ID. */
    leaderboardRanksTable: Table,

    /** A table containing the next bot match ID to be used when generating a match. */
    nextBotMatchIdTable: Table,

    /** A table containing the persisted matches to be tracked by the bot. */
    persistedMatchesTable: Table,

    /** A table contianing the matches played info for a given player and queue. */
    matchesPlayedTable: Table,

    /** The allocation ID of the Elastic IP that bmm.skiff.dev points at. */
    elasticIpAllocationId: string,
}

/**
 * A construct for deploying a container to host the bot. 
 */
export class BotServiceStack extends Stack {
    constructor(scope: Construct, id: string, props: BotServiceStackProps) {
        super(scope, id, props);

        /**
         * VPC 
         */
        const vpc = new Vpc(this, 'MM-Bot-VPC', {
            maxAzs: 1,
            subnetConfiguration: [
                {
                    name: 'PublicSubnet',
                    subnetType: SubnetType.PUBLIC,
                }
            ],
            natGateways: 0,
        });

        /**
         * Security Group
         */
        const ecsSecurityGroup = new SecurityGroup(this, 'EcsSecurityGroup', {
            vpc,
            description: 'Allow inbound HTTP/HTTPS traffic to ECS instances',
            allowAllOutbound: true,
        });
        ecsSecurityGroup.addIngressRule(Peer.anyIpv4(), Port.tcp(80), 'Allow HTTP traffic');
        ecsSecurityGroup.addIngressRule(Peer.anyIpv4(), Port.tcp(443), 'Allow HTTPS traffic');
        ecsSecurityGroup.addIngressRule(Peer.anyIpv4(), Port.tcp(27990), 'Allow TCP traffic for plugin connections')

        /**
         * ECS Cluster
         */
        const cluster = new Cluster(this, 'MM-Bot-Cluster', {
            vpc,
            clusterName: `MM-Bot-Cluster-${props.stage}`,
        });
        const rootVolume: BlockDevice = {
            deviceName: '/dev/xvda',
            volume: BlockDeviceVolume.ebs(
                30,
                {
                    volumeType: EbsDeviceVolumeType.STANDARD,
                }
            )
        };
        const autoScalingGroup = cluster.addCapacity('MM-Bot-DefaultAutoScalingGroup', {
            instanceType: InstanceType.of(InstanceClass.T3A, InstanceSize.MICRO), 
            blockDevices: [rootVolume],
            vpcSubnets: { subnetType: SubnetType.PUBLIC },
            associatePublicIpAddress: true,
            minCapacity: 1,
            maxCapacity: 1,
        });
        autoScalingGroup.addSecurityGroup(ecsSecurityGroup);

        /**
         * Task Definition
         */

        // Build and push the Docker image to the CDK bootstrap's ECR repository
        const dockerImageAsset = new DockerImageAsset(this, 'MM-Bot-Image', {
            directory: path.join(__dirname, '../mm-bot'), // Path to your Dockerfile directory
        });

        // The bootstrap repository expires every image a day after it's pushed, and an ECS
        // deployment keeps pulling the digest it first resolved. A new instance, or a deploy
        // that leaves the task definition unchanged, then fails with CannotPullContainerError.
        // So the task runs from a copy in this stack's own repository, which keeps the last
        // few images. The copy is tagged with the asset hash, so it only changes when the
        // bot's code does, and an unchanged copy is never overwritten by a rebuilt asset.
        const imageRepository = new Repository(this, 'MM-Bot-Repository', {
            repositoryName: `mm-bot-${props.stage}`,
            lifecycleRules: [{
                description: 'Keep the last 5 bot images, so the running one and a few to roll back to stay pullable.',
                maxImageCount: 5,
            }],
        });
        const imageTag = dockerImageAsset.imageTag;
        const imageCopy = new ECRDeployment(this, 'MM-Bot-ImageCopy', {
            src: new DockerImageName(dockerImageAsset.imageUri),
            dest: new DockerImageName(imageRepository.repositoryUriForTag(imageTag)),
        });

        // Define a task role
        const taskRole = new Role(this, 'MM-Bot-TaskRole', {
            assumedBy: new ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        props.secretsBucket.grantReadWrite(taskRole);
        props.playerProfilesTable.grantFullAccess(taskRole);
        props.playerElosTable.grantFullAccess(taskRole);
        props.matchResultsTable.grantFullAccess(taskRole);
        props.matchQueuesTable.grantFullAccess(taskRole);
        props.leaderboardsTable.grantFullAccess(taskRole);
        props.ranksTable.grantFullAccess(taskRole);
        props.leaderboardRanksTable.grantFullAccess(taskRole);
        props.nextBotMatchIdTable.grantFullAccess(taskRole);
        props.persistedMatchesTable.grantFullAccess(taskRole);
        props.matchesPlayedTable.grantFullAccess(taskRole);

        // Define the EC2 task with container details
        const ec2TaskDefinition = new Ec2TaskDefinition(this, 'MM-Bot-Task', {
            taskRole: taskRole,
        });

        /**
         * Container
         */
        const container = ec2TaskDefinition.addContainer('MM-Bot-Container', {
            image: ContainerImage.fromEcrRepository(imageRepository, imageTag),
            logging: AwsLogDriver.awsLogs({ streamPrefix: 'mm-bot' }),
            environment: {
                SECRETS_BUCKET: props.secretsBucket.bucketName,
                PLAYER_PROFILES_TABLE: props.playerProfilesTable.tableName,
                PLAYER_ELOS_TABLE: props.playerElosTable.tableName,
                MATCH_RESULTS_TABLE: props.matchResultsTable.tableName,
                MATCH_QUEUES_TABLE: props.matchQueuesTable.tableName,
                LEADERBOARDS_TABLE: props.leaderboardsTable.tableName,
                RANKS_TABLE: props.ranksTable.tableName,
                LEADERBOARD_RANKS_TABLE: props.leaderboardRanksTable.tableName,
                NEXT_BOT_MATCH_ID_TABLE: props.nextBotMatchIdTable.tableName,
                PERSISTED_MATCHES_TABLE: props.persistedMatchesTable.tableName,
                MATCHES_PLAYED_TABLE: props.matchesPlayedTable.tableName,
                AWS_REGION: 'us-west-2',
                AWS_DEFAULT_REGION: 'us-west-2',
            },
            memoryReservationMiB: 256,
            memoryLimitMiB: 1024,
            healthCheck: {
                command: ['CMD-SHELL', 'curl -f http://localhost:8080/health || exit 1']
            }
        });
    
        container.addPortMappings({
            containerPort: 80,  // This is the port that your application listens to inside the container
            hostPort: 0,        // Setting hostPort to 0 allows ECS to assign an available port dynamically
            protocol: Protocol.TCP,  // Protocol can be TCP or UDP
        }, {
            containerPort: 27990,
            hostPort: 27990,
            protocol: Protocol.TCP  
        });
        
    
        /**
         * EC2 Service
         */
        const ec2Service = new Ec2Service(this, 'MM-Bot-Service', {
            cluster, 
            taskDefinition: ec2TaskDefinition,
            desiredCount: 1,
            placementConstraints: [
                PlacementConstraint.distinctInstances(),
            ],
            healthCheckGracePeriod: Duration.seconds(120),
            minHealthyPercent: 0,
            // Fail the deploy after a few tasks fail to start, instead of CloudFormation
            // waiting hours for a service that can't stabilize.
            circuitBreaker: { rollback: true },
        });
        // The copy has to be in place before the service starts a task that pulls it.
        ec2Service.node.addDependency(imageCopy);

        /**
         * On/off switch and Elastic IP
         */

        // The group is replaced whenever a deploy picks up a new ECS AMI, so both functions
        // and the rule take its name from here rather than from a fixed string.
        const powerEnvironment = {
            ASG_NAME: autoScalingGroup.autoScalingGroupName,
            CLUSTER_NAME: cluster.clusterName,
            SERVICE_NAME: ec2Service.serviceName,
            EIP_ALLOCATION_ID: props.elasticIpAllocationId,
        };
        const powerCode = Code.fromAsset(path.join(__dirname, '../lambdas/bmm_power'), {
            exclude: ['test_*', '__pycache__', '.pytest_cache'],
        });
        const associateAddress = new PolicyStatement({
            actions: ['ec2:AssociateAddress'],
            resources: [
                this.formatArn({ service: 'ec2', resource: 'elastic-ip', resourceName: props.elasticIpAllocationId }),
                this.formatArn({ service: 'ec2', resource: 'instance', resourceName: '*' }),
                this.formatArn({ service: 'ec2', resource: 'network-interface', resourceName: '*' }),
            ],
        });

        // Invoked by hand with {"state": "on" | "off" | "status"}. While off, the instance
        // and the task are gone but the Elastic IP stays allocated, so the bot comes back
        // on the same address.
        const powerFunction = new LambdaFunction(this, 'MM-Bot-PowerFunction', {
            functionName: `bmm-power-${props.stage}`,
            description: 'Turns BMM on or off. Invoke with {"state": "on" | "off" | "status"}.',
            runtime: Runtime.PYTHON_3_12,
            handler: 'handler.power',
            code: powerCode,
            environment: powerEnvironment,
            // Turning off waits up to 3 minutes for the bot's task to stop.
            timeout: Duration.minutes(5),
            logGroup: new LogGroup(this, 'MM-Bot-PowerLogs', { retention: RetentionDays.ONE_MONTH }),
        });
        powerFunction.addToRolePolicy(new PolicyStatement({
            actions: ['autoscaling:UpdateAutoScalingGroup'],
            resources: [autoScalingGroup.autoScalingGroupArn],
        }));
        powerFunction.addToRolePolicy(new PolicyStatement({
            actions: ['ecs:UpdateService', 'ecs:DescribeServices'],
            resources: [ec2Service.serviceArn],
        }));
        powerFunction.addToRolePolicy(new PolicyStatement({
            // Describe calls can't be scoped to a resource.
            actions: ['autoscaling:DescribeAutoScalingGroups', 'ec2:DescribeAddresses'],
            resources: ['*'],
        }));
        powerFunction.addToRolePolicy(associateAddress);

        // Attaches the Elastic IP to every instance the group launches: when the bot is
        // turned on, and when AWS replaces the instance on its own. Before this, a replaced
        // instance kept a random IP until the next deploy.
        const attachFunction = new LambdaFunction(this, 'MM-Bot-AttachEipFunction', {
            functionName: `bmm-attach-eip-${props.stage}`,
            description: 'Attaches the bot\'s Elastic IP to each instance its auto scaling group launches.',
            runtime: Runtime.PYTHON_3_12,
            handler: 'handler.attach_on_launch',
            code: powerCode,
            environment: powerEnvironment,
            // Waits for the launched instance to be running before attaching.
            timeout: Duration.minutes(5),
            logGroup: new LogGroup(this, 'MM-Bot-AttachEipLogs', { retention: RetentionDays.ONE_MONTH }),
        });
        attachFunction.addToRolePolicy(associateAddress);
        attachFunction.addToRolePolicy(new PolicyStatement({
            actions: ['ec2:DescribeInstances'],
            resources: ['*'],
        }));
        new Rule(this, 'MM-Bot-InstanceLaunchRule', {
            description: 'Attaches the bot\'s Elastic IP to each instance its auto scaling group launches.',
            eventPattern: {
                source: ['aws.autoscaling'],
                detailType: ['EC2 Instance Launch Successful'],
                detail: { AutoScalingGroupName: [autoScalingGroup.autoScalingGroupName] },
            },
            targets: [new LambdaTarget(attachFunction, { retryAttempts: 2 })],
        });
    }
}
